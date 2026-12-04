import type { Middleware, ThunkDispatch, UnknownAction } from '@reduxjs/toolkit'
import {
  configureStore,
  createRequestInjection,
  createScopedStore,
  createSlice,
  InjectionValidationError,
} from '@reduxjs/toolkit'
import type {
  CommitResult,
  InjectedModuleHandle,
  RequestGeneration,
  RequestInjectionManager,
} from '@reduxjs/toolkit'

interface RootState {
  counter: { value: number }
}

interface AppDispatch extends ThunkDispatch<
  RootState,
  undefined,
  UnknownAction
> {}

const counterSlice = createSlice({
  name: 'counter',
  initialState: { value: 0 },
  reducers: {
    increment(state) {
      state.value += 1
    },
  },
})

declare const compatibleMiddleware: Middleware<{}, number, AppDispatch>
declare const incompatibleMiddleware: Middleware<{}, string, AppDispatch>
const legacySeedMiddleware: Middleware = () => (next) => (action) =>
  next(action)

describe('requestInjection type tests', () => {
  test('manager bridges wire into configureStore with the stable reducer/middleware', () => {
    const injection = createRequestInjection<RootState, AppDispatch>({
      reducers: { counter: counterSlice.reducer },
    })

    // Let S/M infer from the bridges, exactly like the documented
    // createDynamicMiddleware wiring.
    const store = configureStore({
      reducer: injection.reducer,
      middleware: (gDM) => gDM().prepend(injection.middleware),
    })
    injection.bind(store)

    // The bound store keeps the declared state shape at the static keys.
    expectTypeOf(store.getState().counter.value).toEqualTypeOf<number>()
  })

  test('untyped manager accepts slices, reducers and middleware like the existing APIs', async () => {
    const injection = createRequestInjection()
    const store = configureStore({
      reducer: injection.reducer,
      middleware: (gDM) => gDM().prepend(injection.middleware),
    })
    injection.bind(store)

    const request: RequestGeneration = injection.beginRequest()
    request.injectSlice(counterSlice)
    request.injectSlice(counterSlice, { reducerPath: 'renamedCounter' })
    request.injectReducer('plain', (state = { ok: true }) => state)

    const mw: Middleware = () => (next) => (action) => next(action)
    request.injectMiddleware(mw)

    const result: CommitResult = await request.commit()
    expectTypeOf(result.committed).toEqualTypeOf<boolean>()
    expectTypeOf(result.status).toEqualTypeOf<
      'staging' | 'committed' | 'degraded' | 'rolled-back' | 'ended'
    >()

    const handle: InjectedModuleHandle<{ slices: (typeof counterSlice)[] }> =
      await request.injectModule(async () => ({ slices: [counterSlice] }), {
        key: 'counter-module',
      })
    expectTypeOf(handle.applied).toEqualTypeOf<boolean>()
    expectTypeOf(handle.cancelled).toEqualTypeOf<boolean>()

    request.subscribe(() => {})
    request.trackDisposable(() => {})

    request.rollback()
    await request.end()
    await injection.dispose()
    expect(store).toBeDefined()
  })

  test('parameterized manager rejects incompatible middleware', () => {
    const injection = createRequestInjection<number, AppDispatch>()

    const request = injection.beginRequest()
    request.injectMiddleware(compatibleMiddleware)
    request.injectMiddleware(
      compatibleMiddleware,
      // @ts-expect-error - state type string is not assignable to number
      incompatibleMiddleware,
    )
  })

  test('createScopedStore preserves the declared state type and binds the manager', async () => {
    const scoped = createScopedStore<RootState>({
      reducers: { counter: counterSlice.reducer },
    })

    expectTypeOf(scoped.store.getState().counter.value).toEqualTypeOf<number>()
    expectTypeOf(scoped.injection).toEqualTypeOf<
      RequestInjectionManager<RootState>
    >()

    const request = scoped.beginRequest()
    request.injectSlice(counterSlice)
    const result = await request.commit()
    expectTypeOf(result.generationId).toEqualTypeOf<string>()
    await request.end()
  })

  test('InjectionValidationError is an Error with degradation details', () => {
    const error = new InjectionValidationError({
      code: 'REDUCER_CONFLICT',
      message: 'conflict',
    })
    expectTypeOf(error).toMatchTypeOf<Error>()
    expectTypeOf(error.degradation.code).toEqualTypeOf<
      | 'MODULE_LOAD_FAILED'
      | 'MODULE_CANCELLED'
      | 'REDUCER_CONFLICT'
      | 'MIDDLEWARE_INVALID'
      | 'UNSAFE_MIGRATION'
      | 'VALIDATION_FAILED'
      | 'GENERATION_ENDED'
    >()
  })

  test('legacy seed accepts the old public injection shapes', () => {
    const injection = createRequestInjection()
    injection.beginRequest({
      legacySeed: {
        slices: [counterSlice],
        reducers: { other: counterSlice.reducer },
        middleware: [legacySeedMiddleware],
      },
    })
  })
})
