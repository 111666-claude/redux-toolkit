import type {
  InjectionSliceLike,
  Middleware,
  UnknownAction,
} from '@reduxjs/toolkit'
import {
  configureStore,
  createDynamicMiddleware,
  createRequestInjection,
  createScopedStore,
  createSlice,
  InjectionValidationError,
} from '@reduxjs/toolkit'
import type { RequestGenerationImpl } from '../generation'

const probeType = 'scoped-probe/probe'

const makeProbeMiddleware = (id: number): Middleware => {
  return () => (next) => (action) => {
    if (
      (action as UnknownAction)?.type === probeType &&
      (action as any).payload === id
    ) {
      return id
    }
    return next(action)
  }
}

const makeCountingMiddleware = (name: string, calls: string[]): Middleware => {
  return () => (next) => (action) => {
    calls.push(name)
    return next(action)
  }
}

const deferred = <T>() => {
  let resolve!: (value: T | PromiseLike<T>) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

const makeRouteSlice = (name: string, label: string) =>
  createSlice({
    name,
    initialState: { label, count: 0 },
    reducers: {
      increment(state) {
        state.count += 1
      },
    },
  })

const makeStaticSlice = () =>
  createSlice({
    name: 'app',
    initialState: { ready: true, visits: 0 },
    reducers: {
      visit(state) {
        state.visits += 1
      },
    },
  })

const setupSharedStore = (
  options?: Parameters<typeof createRequestInjection>[0],
) => {
  const appSlice = makeStaticSlice()
  const injection = createRequestInjection({
    reducers: { app: appSlice.reducer },
    ...options,
  })
  const store = configureStore({
    reducer: injection.reducer,
    middleware: (gDM) => gDM().prepend(injection.middleware),
  })
  injection.bind(store)
  return { injection, store, appSlice }
}

describe('createRequestInjection - request generation scoping', () => {
  it('binds injections to a store + generation and isolates sequential requests on one shared store', async () => {
    const routeA = makeRouteSlice('routeA', 'A')
    const routeB = makeRouteSlice('routeB', 'B')
    const { injection, store } = setupSharedStore()

    // Request A injects route A.
    const requestA = injection.beginRequest()
    requestA.injectSlice(routeA)
    const commitA = await requestA.commit()
    expect(commitA.committed).toBe(true)
    expect(commitA.status).toBe('committed')
    expect((store.getState() as any).app).toEqual({ ready: true, visits: 0 })
    expect((store.getState() as any).routeA).toEqual({ label: 'A', count: 0 })
    expect((store.getState() as any).routeB).toBeUndefined()

    store.dispatch(routeA.actions.increment())
    expect((store.getState() as any).routeA.count).toBe(1)

    await requestA.end()

    // Request B on the SAME store must not see A's reducer.
    const requestB = injection.beginRequest()
    requestB.injectSlice(routeB)
    const commitB = await requestB.commit()
    expect(commitB.committed).toBe(true)
    expect((store.getState() as any).routeB).toEqual({ label: 'B', count: 0 })
    expect((store.getState() as any).routeA).toBeUndefined()
    expect((store.getState() as any).app).toEqual({ ready: true, visits: 0 })

    await requestB.end()
  })

  it('gives each generation a private reducer and middleware set', () => {
    const routeA = makeRouteSlice('genA', 'A')
    const routeB = makeRouteSlice('genB', 'B')
    const injection = createRequestInjection()

    const genA = injection.beginRequest() as RequestGenerationImpl
    const genB = injection.beginRequest() as RequestGenerationImpl

    genA.injectSlice(routeA)
    genB.injectSlice(routeB)
    genA.injectMiddleware(makeProbeMiddleware(11))
    genB.injectMiddleware(makeProbeMiddleware(22))

    const stateA = genA.getCombinedReducer()(undefined, { type: '@@test/init' })
    const stateB = genB.getCombinedReducer()(undefined, { type: '@@test/init' })

    expect(stateA).toHaveProperty('genA')
    expect(stateA).not.toHaveProperty('genB')
    expect(stateB).toHaveProperty('genB')
    expect(stateB).not.toHaveProperty('genA')

    // Middleware sets are private too.
    expect(genA['middlewareList']).toHaveLength(1)
    expect(genB['middlewareList']).toHaveLength(1)

    // Version counters are per-generation and advance independently.
    expect(genA.version).toBe(2)
    expect(genB.version).toBe(2)
    genA.injectMiddleware(makeProbeMiddleware(99))
    expect(genA.version).toBe(3)
    expect(genB.version).toBe(2)
  })

  it('seeds every request from the static base, never from the previous request', async () => {
    const staticSlice = makeStaticSlice()
    const routeA = makeRouteSlice('routeA', 'A')
    const { injection } = setupSharedStore({
      reducers: { app: staticSlice.reducer },
    })

    const first = injection.beginRequest()
    first.injectSlice(routeA)
    await first.commit()
    await first.end()

    const second = injection.beginRequest()
    // A fresh generation only contains the static base.
    const impl = second as RequestGenerationImpl
    expect([...impl['reducerMap'].keys()]).toEqual(['app'])
    second.injectSlice(makeRouteSlice('routeB', 'B'))
    await second.commit()
    expect([...impl['reducerMap'].keys()]).toEqual(['app', 'routeB'])
    await second.end()
  })

  it('does not emit combineReducers unexpected-key warnings across commit/end transitions', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const routeA = makeRouteSlice('warnRouteA', 'A')
      const routeB = makeRouteSlice('warnRouteB', 'B')
      const { injection, store } = setupSharedStore()

      const reqA = injection.beginRequest()
      reqA.injectSlice(routeA)
      await reqA.commit()
      store.dispatch(routeA.actions.increment())
      await reqA.end()

      const reqB = injection.beginRequest()
      reqB.injectSlice(routeB)
      await reqB.commit()
      await reqB.end()

      const unexpectedKeyWarnings = errorSpy.mock.calls.filter((call) =>
        String(call[0]).includes('Unexpected key'),
      )
      expect(unexpectedKeyWarnings).toHaveLength(0)
      expect((store.getState() as any).warnRouteA).toBeUndefined()
      expect((store.getState() as any).warnRouteB).toBeUndefined()
    } finally {
      errorSpy.mockRestore()
    }
  })

  it('keeps two interleaved generations isolated from each other', async () => {
    const routeA = makeRouteSlice('interleavedA', 'A')
    const routeB = makeRouteSlice('interleavedB', 'B')
    const { injection, store } = setupSharedStore()

    const genA = injection.beginRequest()
    const genB = injection.beginRequest()

    genA.injectSlice(routeA)
    genB.injectSlice(routeB)

    await genA.commit()
    expect((store.getState() as any).interleavedA).toBeDefined()
    expect((store.getState() as any).interleavedB).toBeUndefined()

    await genB.commit()
    expect((store.getState() as any).interleavedB).toBeDefined()
    // After B commits the manager active path is B; A's key is not in B's map.
    expect((store.getState() as any).interleavedA).toBeUndefined()

    // A's own private reducer set still describes only A.
    const implA = genA as RequestGenerationImpl
    const stateA = implA.getCombinedReducer()(undefined, { type: 'x' })
    expect(stateA).toHaveProperty('interleavedA')
    expect(stateA).not.toHaveProperty('interleavedB')

    await genA.end()
    await genB.end()
  })
})

describe('createRequestInjection - idempotency', () => {
  it('ignores repeated injection of the same slice reference', async () => {
    const route = makeRouteSlice('idemSlice', 'idem')
    const { injection, store } = setupSharedStore()
    const request = injection.beginRequest()

    request.injectSlice(route)
    request.injectSlice(route)
    request.injectSlice({ reducerPath: 'idemSlice', reducer: route.reducer })

    const impl = request as RequestGenerationImpl
    // The generation is seeded with the static `app` reducer plus the single
    // idempotent `idemSlice` path; repeated same-reference injections add nothing.
    expect([...impl['reducerMap'].keys()]).toEqual(['app', 'idemSlice'])
    expect(impl['reducerMap'].get('idemSlice')).toBe(route.reducer)

    await request.commit()
    expect((store.getState() as any).idemSlice).toEqual({
      label: 'idem',
      count: 0,
    })
    store.dispatch(route.actions.increment())
    expect((store.getState() as any).idemSlice.count).toBe(1)
    await request.end()
  })

  it('deduplicates middleware by reference while preserving insertion order', async () => {
    const calls: string[] = []
    const mw1 = makeCountingMiddleware('mw1', calls)
    const mw2 = makeCountingMiddleware('mw2', calls)
    const injection = createRequestInjection()
    const store = configureStore({
      reducer: injection.reducer,
      middleware: (gDM) => gDM().prepend(injection.middleware),
    })
    injection.bind(store)

    const request = injection.beginRequest()
    request.injectMiddleware(mw1, mw2, mw1)
    const impl = request as RequestGenerationImpl
    expect(impl['middlewareList']).toEqual([mw1, mw2])

    await request.commit()
    calls.length = 0 // the commit init poke also traverses the chain
    store.dispatch({ type: 'ping' })
    // Each distinct middleware runs exactly once despite mw1 injected twice.
    expect(calls.filter((name) => name === 'mw1')).toHaveLength(1)
    expect(calls.filter((name) => name === 'mw2')).toHaveLength(1)
    expect(calls.indexOf('mw1')).toBeLessThan(calls.indexOf('mw2'))
    await request.end()
  })

  it('loads and applies the same module key only once', async () => {
    const route = makeRouteSlice('modSlice', 'module')
    const loader = vi.fn(async () => ({ slices: [route] }))
    const { injection, store } = setupSharedStore()
    const request = injection.beginRequest()

    const first = await request.injectModule(loader, { key: 'route-module' })
    const second = await request.injectModule(loader, { key: 'route-module' })

    expect(loader).toHaveBeenCalledTimes(1)
    expect(second).toBe(first)
    expect(first.applied).toBe(true)

    await request.commit()
    expect((store.getState() as any).modSlice).toEqual({
      label: 'module',
      count: 0,
    })
    await request.end()
  })
})

describe('createRequestInjection - cancellation and resource release', () => {
  it('cancels an unfinished module when the request ends and releases disposables', async () => {
    const slowRoute = makeRouteSlice('slowRoute', 'slow')
    const moduleDispose = vi.fn()
    const trackedDispose = vi.fn()
    const d = deferred<{ slices: unknown[]; dispose: () => void }>()

    const { injection, store } = setupSharedStore()
    const request = injection.beginRequest()
    request.trackDisposable(trackedDispose)

    const moduleHandle = request.injectModule(() => d.promise, {
      key: 'slow-module',
    })

    await request.end()

    expect(request.signal.aborted).toBe(true)
    expect(trackedDispose).toHaveBeenCalledTimes(1)

    // The loader settles after the request is gone: its contents must be
    // discarded rather than injected into a dead generation / shared store.
    d.resolve({ slices: [slowRoute], dispose: moduleDispose })
    const handle = await moduleHandle
    expect(handle.cancelled).toBe(true)
    expect(handle.applied).toBe(false)
    expect(moduleDispose).not.toHaveBeenCalled()

    const endedCommit = await request.commit()
    expect(endedCommit.committed).toBe(false)
    expect(endedCommit.status).toBe('ended')

    expect((store.getState() as any).slowRoute).toBeUndefined()
  })

  it('runs module dispose hooks and store subscriptions on end', async () => {
    const route = makeRouteSlice('disposeRoute', 'dispose')
    const moduleDispose = vi.fn()
    const { injection, store } = setupSharedStore()

    const request = injection.beginRequest()
    await request.injectModule(
      async () => ({ slices: [route], dispose: moduleDispose }),
      { key: 'dispose-module' },
    )
    await request.commit()

    const listener = vi.fn()
    const unsubscribeTracked = request.subscribe(listener)
    expect(typeof unsubscribeTracked).toBe('function')

    store.dispatch({ type: 'anything' })
    expect(listener).toHaveBeenCalled()

    await request.end()
    expect(moduleDispose).toHaveBeenCalledTimes(1)

    // The store subscription was released: further dispatches do not call it.
    store.dispatch({ type: 'after-end' })
    const callsAfterEnd = listener.mock.calls.length
    store.dispatch({ type: 'after-end-2' })
    expect(listener.mock.calls.length).toBe(callsAfterEnd)
  })

  it('is safe to end a request more than once', async () => {
    const { injection } = setupSharedStore()
    const request = injection.beginRequest()
    await request.end()
    await expect(request.end()).resolves.toBeUndefined()
  })

  it('does not activate a generation that ends while commit is waiting on modules', async () => {
    const d = deferred<{ slices: unknown[] }>()
    const raceRoute = makeRouteSlice('raceRoute', 'race')
    const { injection, store } = setupSharedStore()

    const request = injection.beginRequest()
    request.injectModule(() => d.promise, { key: 'race-module' })

    // Commit is in flight, blocked on the pending module load.
    const commitPromise = request.commit()
    await Promise.resolve()

    // The request finishes (e.g. client aborted / response sent) first.
    await request.end()
    d.resolve({ slices: [raceRoute] })

    const result = await commitPromise
    expect(result.committed).toBe(false)
    expect(result.status).toBe('ended')
    // The store keeps serving the static base path; the late module never lands.
    expect((store.getState() as any).app).toEqual({ ready: true, visits: 0 })
    expect((store.getState() as any).raceRoute).toBeUndefined()
  })

  it('manager.dispose ends all active generations', async () => {
    const dispose = vi.fn()
    const { injection } = setupSharedStore()
    const req1 = injection.beginRequest()
    const req2 = injection.beginRequest()
    req1.trackDisposable(dispose)
    req2.trackDisposable(dispose)
    await injection.dispose()
    expect(dispose).toHaveBeenCalledTimes(2)
  })
})

describe('createRequestInjection - validate, commit, degrade and rollback', () => {
  it('validates the whole plan before commit and degrades explicitly on reducer conflict', async () => {
    const baseReducer = (state = 'base-conflict', action: UnknownAction) =>
      action.type === 'set-base' ? 'base-updated' : state
    const conflictingReducer = (
      state = 'new-conflict',
      action: UnknownAction,
    ) => (action.type === 'set-override' ? 'overridden-value' : state)
    const goodSlice = makeRouteSlice('goodSlice', 'good')

    const injection = createRequestInjection({
      reducers: { conflictPath: baseReducer },
    })
    const store = configureStore({
      reducer: injection.reducer,
      middleware: (gDM) => gDM().prepend(injection.middleware),
    })
    injection.bind(store)

    const request = injection.beginRequest()
    request.injectReducer('conflictPath', conflictingReducer)
    request.injectSlice(goodSlice)

    const result = await request.commit()
    expect(result.committed).toBe(false)
    expect(result.status).toBe('degraded')
    expect(result.degradation?.code).toBe('REDUCER_CONFLICT')
    expect(request.status).toBe('degraded')

    // Atomic: neither the conflicting reducer nor the valid sibling slice is
    // visible — the store keeps serving the static base path.
    expect(store.getState().conflictPath).toBe('base-conflict')
    expect((store.getState() as any).goodSlice).toBeUndefined()
    store.dispatch({ type: 'set-base' })
    expect(store.getState().conflictPath).toBe('base-updated')

    // A follow-up request with explicit override commits cleanly. Existing
    // state for the path is preserved (old/new data coexistence), while the
    // new reducer reference now owns future transitions.
    const next = injection.beginRequest()
    next.injectReducer('conflictPath', conflictingReducer, {
      overrideExisting: true,
    })
    next.injectSlice(goodSlice)
    const nextResult = await next.commit()
    expect(nextResult.committed).toBe(true)
    expect(store.getState().conflictPath).toBe('base-updated')
    expect((store.getState() as any).goodSlice).toEqual({
      label: 'good',
      count: 0,
    })
    store.dispatch({ type: 'set-override' })
    expect(store.getState().conflictPath).toBe('overridden-value')
    await next.end()
  })

  it('degrades on module load failure without partial success', async () => {
    const goodSlice = makeRouteSlice('afterBad', 'ok')
    const injection = createRequestInjection()
    const store = configureStore({
      reducer: injection.reducer,
      middleware: (gDM) => gDM().prepend(injection.middleware),
    })
    injection.bind(store)

    const request = injection.beginRequest()
    await request.injectModule(
      async () => {
        throw new Error('network down')
      },
      { key: 'bad-module' },
    )
    request.injectSlice(goodSlice)

    const result = await request.commit()
    expect(result.committed).toBe(false)
    expect(result.degradation?.code).toBe('MODULE_LOAD_FAILED')
    expect(result.degradation?.message).toContain('network down')
    expect((store.getState() as any).afterBad).toBeUndefined()
  })

  it('throws an aggregated InjectionValidationError under the error policy', async () => {
    const injection = createRequestInjection({
      reducers: { dup: (state = 0) => state },
      onConflict: 'error',
    })
    const store = configureStore({ reducer: injection.reducer })
    injection.bind(store)

    const request = injection.beginRequest()
    request.injectReducer('dup', (state = 1) => state)

    await expect(request.commit()).rejects.toBeInstanceOf(
      InjectionValidationError,
    )
    // The failed plan was never activated: the base reducer still owns the path.
    expect(store.getState().dup).toBe(0)
    expect(request.status).toBe('degraded')
  })

  it('supports runtime rollback that restores the base path without restart', async () => {
    const calls: string[] = []
    const route = makeRouteSlice('rollbackSlice', 'rb')
    const mw = makeCountingMiddleware('rollbackMw', calls)
    const { injection, store } = setupSharedStore()

    const request = injection.beginRequest()
    request.injectSlice(route)
    request.injectMiddleware(mw)
    await request.commit()

    expect((store.getState() as any).rollbackSlice).toBeDefined()
    store.dispatch({ type: 'before-rollback' })
    expect(calls).toContain('rollbackMw')

    const rollbackResult = request.rollback()
    expect(rollbackResult.status).toBe('rolled-back')
    expect(rollbackResult.committed).toBe(false)

    // The injected reducer key is gone and the injected middleware is out of
    // the chain after the runtime switch.
    expect((store.getState() as any).rollbackSlice).toBeUndefined()
    const callsBefore = calls.length
    store.dispatch({ type: 'after-rollback' })
    expect(calls.length).toBe(callsBefore)

    // manager-level rollback is a no-op once on base.
    expect(injection.rollbackActive()).toBeNull()
    await request.end()
  })

  it('reports degradation through onDegrade callback', async () => {
    const onDegrade = vi.fn()
    const injection = createRequestInjection({
      reducers: { p: (state = 0) => state },
      onDegrade,
    })
    const store = configureStore({ reducer: injection.reducer })
    injection.bind(store)
    const request = injection.beginRequest()
    request.injectReducer('p', (state = 1) => state)
    await request.commit()
    expect(onDegrade).toHaveBeenCalledTimes(1)
    expect(onDegrade.mock.calls[0][0].code).toBe('REDUCER_CONFLICT')
  })

  it('converts a valid legacy registry seed into the scoped generation', async () => {
    const legacySlice = makeRouteSlice('legacySeedSlice', 'legacy')
    const legacyMw = makeProbeMiddleware(31)
    const injection = createRequestInjection()
    const store = configureStore({
      reducer: injection.reducer,
      middleware: (gDM) => gDM().prepend(injection.middleware),
    })
    injection.bind(store)

    const request = injection.beginRequest({
      legacySeed: {
        slices: [legacySlice],
        reducers: { legacyMap: (state = { ok: true }) => state },
        middleware: [legacyMw],
      },
    })

    const result = await request.commit()
    expect(result.committed).toBe(true)
    expect((store.getState() as any).legacySeedSlice).toEqual({
      label: 'legacy',
      count: 0,
    })
    expect((store.getState() as any).legacyMap).toEqual({ ok: true })
    expect(store.dispatch({ type: probeType, payload: 31 } as any)).toBe(31)
    await request.end()
  })

  it('enters explicit UNSAFE_MIGRATION degradation when a legacy seed cannot be converted', async () => {
    const onDegrade = vi.fn()
    const injection = createRequestInjection({ onDegrade })
    const store = configureStore({ reducer: injection.reducer })
    injection.bind(store)

    const request = injection.beginRequest({
      legacySeed: {
        // A malformed old-registry entry (reducer is not a function).
        slices: [
          {
            reducerPath: 'brokenLegacy',
            reducer: 'not-a-reducer',
          } as unknown as InjectionSliceLike,
        ],
        // A convertible sibling must NOT be partially applied.
        reducers: { convertible: (state = 'present') => state },
      },
    })

    const result = await request.commit()
    expect(result.committed).toBe(false)
    expect(result.status).toBe('degraded')
    expect(result.degradation?.code).toBe('UNSAFE_MIGRATION')
    expect(onDegrade).toHaveBeenCalledTimes(1)
    expect(onDegrade.mock.calls[0][0].code).toBe('UNSAFE_MIGRATION')
    expect((store.getState() as any).brokenLegacy).toBeUndefined()
    expect((store.getState() as any).convertible).toBeUndefined()

    // Runtime rollback/cleanup still works and the store remains usable.
    request.rollback()
    store.dispatch({ type: 'still-alive' })
    await request.end()
    expect(store.dispatch({ type: 'after-cleanup' })).toBeDefined()
  })
})

describe('createRequestInjection - dispatch compatibility', () => {
  it('preserves middleware insertion order and applies nested dispatches immediately', async () => {
    const order: string[] = []
    const seedMw = makeCountingMiddleware('seed', order)
    const m1 = makeCountingMiddleware('m1', order)
    const m2 = makeCountingMiddleware('m2', order)

    const probe2 = makeProbeMiddleware(2)

    const { store, injection } = createScopedStore({
      reducers: { static: (state = { ok: true }) => state },
      scopedMiddleware: [seedMw],
      middleware: (gDM) =>
        gDM().concat(makeCountingMiddleware('outer-static', order)),
    })

    let request: ReturnType<typeof injection.beginRequest>
    const addAndDispatch: Middleware = (api) => (next) => (action) => {
      if ((action as any).type === 'add-and-dispatch') {
        request.injectMiddleware(probe2)
        return api.dispatch({ type: probeType, payload: 2 } as UnknownAction)
      }
      return next(action)
    }

    request = injection.beginRequest()
    request.injectMiddleware(m1, m2, addAndDispatch)
    await request.commit()

    order.length = 0
    store.dispatch({ type: 'plain-action' })
    expect(order).toEqual(['seed', 'm1', 'm2', 'outer-static'])

    // Newly added middleware inside a nested dispatch is picked up immediately.
    const result = store.dispatch({ type: 'add-and-dispatch' } as UnknownAction)
    expect(result).toBe(2)
    await request.end()
  })

  it('coexists with a legacy createDynamicMiddleware instance in the same store', async () => {
    const legacy = createDynamicMiddleware()
    const scoped = createRequestInjection()

    const legacyProbe = makeProbeMiddleware(7)
    const scopedProbe = makeProbeMiddleware(8)

    const store = configureStore({
      reducer: scoped.reducer,
      middleware: (gDM) =>
        gDM().prepend(scoped.middleware).concat(legacy.middleware),
    })
    scoped.bind(store)

    legacy.addMiddleware(legacyProbe)

    const request = scoped.beginRequest()
    request.injectMiddleware(scopedProbe)

    const result = await request.commit()
    expect(result.committed).toBe(true)
    expect(store.dispatch({ type: probeType, payload: 7 } as any)).toBe(7)
    expect(store.dispatch({ type: probeType, payload: 8 } as any)).toBe(8)

    await request.end()
  })

  it('preserves hydrated preloaded state while adding request reducers', async () => {
    const staticSlice = makeStaticSlice()
    const route = makeRouteSlice('hydratedRoute', 'h')
    const injection = createRequestInjection({
      reducers: { app: staticSlice.reducer },
    })
    const store = configureStore({
      reducer: injection.reducer,
      preloadedState: { app: { ready: true, visits: 42 } },
      middleware: (gDM) => gDM().prepend(injection.middleware),
    })
    injection.bind(store)

    expect((store.getState() as any).app.visits).toBe(42)

    const request = injection.beginRequest()
    request.injectSlice(route)
    await request.commit()

    expect((store.getState() as any).app.visits).toBe(42)
    expect((store.getState() as any).hydratedRoute).toEqual({
      label: 'h',
      count: 0,
    })
    await request.end()
  })

  it('supports live browser mode where injections apply without an explicit commit', () => {
    const route = makeRouteSlice('liveSlice', 'live')
    const injection = createRequestInjection()
    const store = configureStore({
      reducer: injection.reducer,
      middleware: (gDM) => gDM().prepend(injection.middleware),
    })
    injection.bind(store)

    const request = injection.beginRequest({ live: true })
    expect(request.status).toBe('committed')
    request.injectSlice(route)
    // The next dispatch runs the rebuilt combined reducer and initializes it.
    store.dispatch({ type: 'bootstrap' })
    expect((store.getState() as any).liveSlice).toEqual({
      label: 'live',
      count: 0,
    })
    void request.end()
  })
})

describe('createScopedStore', () => {
  it('wires the manager to the store and returns a beginRequest shortcut', async () => {
    const route = makeRouteSlice('factoryRoute', 'factory')
    const { store, injection, beginRequest } = createScopedStore({
      reducers: { app: makeStaticSlice().reducer },
    })

    // The manager is already bound: subscription sugar works.
    const request = beginRequest()
    const listener = vi.fn()
    request.subscribe(listener)

    request.injectSlice(route)
    const result = await request.commit()
    expect(result.committed).toBe(true)
    expect((store.getState() as any).factoryRoute).toBeDefined()

    store.dispatch({ type: 'tick' })
    expect(listener).toHaveBeenCalled()
    expect(injection.activeGeneration.id).toBe(request.id)

    await request.end()
  })
})
