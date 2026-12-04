import type { Middleware, Store, UnknownAction } from 'redux'
import { configureStore } from '../configureStore'
import type { ConfigureStoreOptions, EnhancedStore } from '../configureStore'
import { createRequestInjection } from './manager'
import type {
  InjectionReducersInput,
  RequestGeneration,
  RequestInjectionManager,
  RequestInjectionOptions,
} from './types'

/**
 * Options for {@link createScopedStore}.
 *
 * The scoped injection bridge owns the root reducer, so `reducer` from
 * `configureStore` options is replaced by `reducers` (the static reducer set
 * seeded into every request generation). All other `configureStore` options
 * (including `preloadedState`, `devTools`, `enhancers` and the middleware
 * builder) keep their normal meaning.
 *
 * @public
 */
export interface CreateScopedStoreOptions<State = any> extends Omit<
  ConfigureStoreOptions<State>,
  'reducer'
> {
  /**
   * Static reducers present in every request generation. Accepts a reducer map
   * or an array of slice-like objects. Hydrated `preloadedState` for these
   * keys is preserved across generation commits.
   */
  reducers?: InjectionReducersInput

  /**
   * Middleware seeded inside the scoped meta-chain for every request
   * generation (in order). Per-route middleware added via
   * `request.injectMiddleware(...)` is appended after these.
   */
  scopedMiddleware?: ReadonlyArray<Middleware<any, State>>

  /**
   * Position of the scoped meta-middleware relative to the store's regular
   * middleware chain (RTK defaults and any `middleware` builder). Defaults
   * to `'prepend'`, matching `createDynamicMiddleware` usage.
   */
  scopedMiddlewarePosition?: 'prepend' | 'append'

  /** Policy/reporting options for the injection manager. */
  injection?: Omit<RequestInjectionOptions<State>, 'reducers' | 'middleware'>
}

/**
 * The store plus its bound scoped injection coordinator.
 *
 * @public
 */
export interface ScopedStoreResult<State = any> {
  store: EnhancedStore<State>
  injection: RequestInjectionManager<State>
  /** Convenience shortcut for `injection.beginRequest()`. */
  beginRequest: (
    options?: Parameters<RequestInjectionManager<State>['beginRequest']>[0],
  ) => RequestGeneration<State>
}

/**
 * Create a `configureStore` store wired to a {@link RequestInjectionManager}.
 *
 * This is the recommended entry point for SSR servers that create one store
 * per request (or reuse a store across sequential requests): the returned
 * `injection` is already bound to `store`, so `request.subscribe()` and the
 * post-commit state initialization work automatically.
 *
 * In a browser SPA you can instead call `createRequestInjection()` once and
 * wire its stable `reducer`/`middleware` bridges into `configureStore`, then
 * keep a single long-lived `beginRequest({ live: true })` generation for
 * classic dynamic injection.
 *
 * @public
 */
export function createScopedStore<State = any>(
  options: CreateScopedStoreOptions<State> = {},
): ScopedStoreResult<State> {
  const {
    reducers,
    scopedMiddleware,
    scopedMiddlewarePosition = 'prepend',
    injection: injectionOptions,
    middleware: userMiddleware,
    ...storeOptions
  } = options

  const injection = createRequestInjection<State>({
    ...injectionOptions,
    reducers,
    middleware:
      scopedMiddleware as RequestInjectionOptions<State>['middleware'],
  })

  // The scoped bridge owns the root reducer and is inserted into the chain
  // explicitly; the generic tuple inference of configureStore is intentionally
  // bypassed at this boundary (the public result is typed as EnhancedStore).
  const store = configureStore({
    ...storeOptions,
    reducer: injection.reducer,
    middleware: (getDefaultMiddleware: any) => {
      const baseChain: Middleware<any, State>[] =
        typeof userMiddleware === 'function'
          ? userMiddleware(getDefaultMiddleware)
          : getDefaultMiddleware()

      const bridge = injection.middleware as Middleware<any, State>
      return scopedMiddlewarePosition === 'append'
        ? [...baseChain, bridge]
        : [bridge, ...baseChain]
    },
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  } as any) as EnhancedStore<State>

  injection.bind(store as Store<State, UnknownAction>)

  return {
    store,
    injection,
    beginRequest: (beginOptions) => injection.beginRequest(beginOptions),
  }
}
