import { renderToString } from 'react-dom/server'
import { Provider, useSelector } from 'react-redux'
import {
  configureStore,
  createRequestInjection,
  createScopedStore,
  createSlice,
} from '@reduxjs/toolkit'
import type { ReactNode } from 'react'

const makeFeatureSlice = (reducerPath: string, title: string) =>
  createSlice({
    name: reducerPath,
    initialState: { title, items: [`${title}-item`] },
    reducers: {},
  })

function FeatureView({ reducerPath }: { reducerPath: string }) {
  const title = useSelector(
    (state: Record<string, { title?: string }>) => state[reducerPath]?.title,
  )
  const items = useSelector(
    (state: Record<string, { items?: string[] }>) =>
      state[reducerPath]?.items ?? [],
  )
  return (
    <div>
      <h1>{title}</h1>
      <ul>
        {items.map((item) => (
          <li key={item}>{item}</li>
        ))}
      </ul>
    </div>
  )
}

function renderRequest(
  store: ReturnType<typeof createScopedStore>['store'],
  reducerPath: string,
  children?: ReactNode,
) {
  return renderToString(
    <Provider store={store}>
      {children ?? <FeatureView reducerPath={reducerPath} />}
    </Provider>,
  )
}

describe('SSR route injection - request generation isolation', () => {
  it('renders only the slice injected for each per-request store', async () => {
    const sliceA = makeFeatureSlice('routeA', 'AlphaRoute')
    const sliceB = makeFeatureSlice('routeB', 'BetaRoute')

    // Canonical SSR architecture: one scoped store per request.
    const scopedA = createScopedStore({
      reducers: { shell: (state = 'shell') => state },
    })
    const scopedB = createScopedStore({
      reducers: { shell: (state = 'shell') => state },
    })

    const requestA = scopedA.beginRequest()
    requestA.injectSlice(sliceA)
    await requestA.commit()

    const requestB = scopedB.beginRequest()
    requestB.injectSlice(sliceB)
    await requestB.commit()

    // Interleave rendering after both injections, as a server might pipeline.
    const htmlA = renderRequest(scopedA.store, 'routeA')
    const htmlB = renderRequest(scopedB.store, 'routeB')

    expect(htmlA).toContain('AlphaRoute')
    expect(htmlA).toContain('AlphaRoute-item')
    expect(htmlA).not.toContain('BetaRoute')
    expect(htmlB).toContain('BetaRoute')
    expect(htmlB).toContain('BetaRoute-item')
    expect(htmlB).not.toContain('AlphaRoute')

    await requestA.end()
    await requestB.end()
  })

  it('keeps sequential requests on a shared store from seeing the previous route', async () => {
    // Same mount path across requests, different slice references/data — the
    // exact "shared store + per-route lazy injection" SSR hazard.
    const sliceA = makeFeatureSlice('sharedRoute', 'PreviousRoute')
    const sliceB = makeFeatureSlice('sharedRoute', 'CurrentRoute')

    const injection = createRequestInjection({
      reducers: { shell: (state = 'shell') => state },
    })
    const store = configureStore({
      reducer: injection.reducer,
      middleware: (gDM) => gDM().prepend(injection.middleware),
    })
    injection.bind(store)

    const requestA = injection.beginRequest()
    requestA.injectSlice(sliceA)
    await requestA.commit()
    const htmlA = renderRequest(store, 'sharedRoute')
    expect(htmlA).toContain('PreviousRoute')
    await requestA.end()

    const requestB = injection.beginRequest()
    requestB.injectSlice(sliceB)
    await requestB.commit()
    const htmlB = renderRequest(store, 'sharedRoute')
    expect(htmlB).toContain('CurrentRoute')
    expect(htmlB).not.toContain('PreviousRoute')

    await requestB.end()
  })

  it('discards a late route module that resolves after its request ended', async () => {
    const lateSlice = makeFeatureSlice('lateRoute', 'LateRoute')
    const currentSlice = makeFeatureSlice('currentRoute', 'CurrentRoute')
    let resolveLate!: (value: { slices: unknown[] }) => void
    const lateLoad = new Promise<{ slices: unknown[] }>((resolve) => {
      resolveLate = resolve
    })

    const scoped = createScopedStore({
      reducers: { shell: (state = 'shell') => state },
    })

    const staleRequest = scoped.beginRequest()
    const lateHandle = staleRequest.injectModule(() => lateLoad, {
      key: 'late-route',
    })
    await staleRequest.end()

    // The late import resolves after the request has been rendered and torn down.
    resolveLate({ slices: [lateSlice] })
    const handle = await lateHandle
    expect(handle.cancelled).toBe(true)

    // The next request renders its own route only.
    const currentRequest = scoped.beginRequest()
    currentRequest.injectSlice(currentSlice)
    await currentRequest.commit()
    const html = renderRequest(scoped.store, 'currentRoute')
    expect(html).toContain('CurrentRoute')
    expect(html).not.toContain('LateRoute')
    expect((scoped.store.getState() as any).lateRoute).toBeUndefined()

    await currentRequest.end()
  })
})
