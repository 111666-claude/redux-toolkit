import type {
  Dispatch,
  Middleware,
  MiddlewareAPI,
  Reducer,
  Store,
  UnknownAction,
} from 'redux'
import { RequestGenerationImpl } from './generation'
import type { GenerationHost } from './generation'
import type {
  BeginRequestOptions,
  CommitResult,
  InjectionDegradation,
  RequestGeneration,
  RequestInjectionManager,
  RequestInjectionOptions,
} from './types'

/**
 * Create a store-bound request-scoped injection coordinator.
 *
 * The returned `reducer` and `middleware` are stable bridges that wire into a
 * normal `configureStore` call once per store:
 *
 * ```ts
 * const injection = createRequestInjection({
 *   reducers: { static: staticSlice.reducer },
 * })
 * const store = configureStore({
 *   reducer: injection.reducer,
 *   middleware: (gDM) => gDM().prepend(injection.middleware),
 * })
 * injection.bind(store)
 *
 * // Per SSR request:
 * const request = injection.beginRequest()
 * request.injectSlice(routeSlice)
 * await request.injectModule(() => import('./routes/foo'), { key: 'foo' })
 * await request.commit()
 * // ... render with `store` ...
 * await request.end()
 * ```
 *
 * Every request generation owns private reducer/middleware sets seeded only
 * from the static configuration, so a store reused across sequential
 * requests cannot carry a previous request's injections into the next render.
 * For fully concurrent SSR requests, create one manager/store per request
 * (see {@link createScopedStore}) — a single Redux store has one state tree.
 *
 * @public
 */
export function createRequestInjection<
  State = any,
  DispatchType extends Dispatch<UnknownAction> = Dispatch<UnknownAction>,
>(
  options: RequestInjectionOptions<State, DispatchType> = {},
): RequestInjectionManager<State, DispatchType> {
  let sequence = 0
  let boundStore: Store<State, UnknownAction> | null = null
  let capturedApi: MiddlewareAPI<DispatchType, State> | null = null
  const generations = new Set<RequestGenerationImpl<State, DispatchType>>()

  const logDegradation =
    options.logDegradation ??
    (typeof process !== 'undefined' && process.env?.NODE_ENV !== 'production')

  const reportDegradation = (
    degradation: InjectionDegradation,
    generation: RequestGenerationImpl<State, DispatchType>,
  ): void => {
    if (logDegradation) {
      // eslint-disable-next-line no-console
      console.error(
        `[requestInjection] generation "${generation.id}" degraded (${degradation.code}): ${degradation.message}`,
        degradation.cause ?? degradation.issues ?? '',
      )
    }
    options.onDegrade?.(degradation, generation)
  }

  // The active path pointer and the static base generation are declared
  // before the host callbacks that close over them.
  let active: RequestGenerationImpl<State, DispatchType>
  let baseGeneration: RequestGenerationImpl<State, DispatchType>

  const pokeInit = (
    generation: RequestGenerationImpl<State, DispatchType>,
  ): void => {
    if (options.initializeState === false) return
    const action = {
      type: `@@requestInjection/INIT/${generation.id}`,
      meta: { requestInjection: true, generationId: generation.id },
    } as UnknownAction
    try {
      if (boundStore) {
        boundStore.dispatch(action)
      } else if (capturedApi) {
        capturedApi.dispatch(action)
      }
    } catch {
      // An init poke must never break commit/rollback; the next real dispatch
      // initializes newly mounted reducers through combineReducers as usual.
    }
  }

  const host: GenerationHost<State, DispatchType> = {
    options,
    reportDegradation,
    isActive: (generation) => active === generation,
    activate: (generation) => {
      active = generation
    },
    restorePrevious: (generation) => {
      const target = generation.previousActive ?? baseGeneration
      active = target
      pokeInit(target)
    },
    pokeInit,
    getStore: () => boundStore,
    unregister: (generation) => {
      generations.delete(generation)
    },
  }

  baseGeneration = new RequestGenerationImpl<State, DispatchType>({
    sequence: 0,
    host,
    seedReducers: options.reducers,
    seedMiddleware: options.middleware,
    previousActive: null,
    isBase: true,
  })
  active = baseGeneration

  // The root bridge always delegates to the active generation's combined
  // reducer. When the active generation changes (commit / rollback / end),
  // the store's previous state may contain keys owned by the outgoing
  // generation. Strip those before delegating so Redux's combineReducers does
  // not emit unexpected-key warnings and the state tree matches the new set
  // atomically on the transition dispatch.
  const reducer: Reducer<State, UnknownAction, any> = (state, action) => {
    const generation = active
    const combined = generation.getCombinedReducer()
    if (state && typeof state === 'object') {
      const knownKeys = generation.getReducerKeys()
      const stateRecord = state as Record<string, unknown>
      const hasUnexpectedKey = Object.keys(stateRecord).some(
        (key) => !knownKeys.includes(key),
      )
      if (hasUnexpectedKey) {
        const sanitized: Record<string, unknown> = {}
        for (const key of knownKeys) {
          if (Object.prototype.hasOwnProperty.call(stateRecord, key)) {
            sanitized[key] = stateRecord[key]
          }
        }
        return combined(sanitized, action) as State
      }
    }
    return combined(state as any, action) as State
  }

  // The bridge is a standard Redux meta-middleware. Redux's Middleware types
  // erase action variance, so the cached composed dispatch is held as `any`
  // (the same boundary trade-off `dynamicMiddleware` makes).
  const middleware = ((api: MiddlewareAPI<DispatchType, State>) => {
    capturedApi = api

    let cachedGeneration: RequestGenerationImpl<State, DispatchType> | null =
      null
    let cachedVersion = -1
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let cachedDispatch: any = (next: Dispatch) => next

    return (next: Dispatch) => (action: UnknownAction) => {
      const generation = active
      if (
        generation !== cachedGeneration ||
        generation.version !== cachedVersion
      ) {
        cachedDispatch = generation.composeChain(api, next)
        cachedGeneration = generation
        cachedVersion = generation.version
      }
      return cachedDispatch(action)
    }
  }) as unknown as Middleware<{}, State, DispatchType>

  let manager: RequestInjectionManager<State, DispatchType>

  const bind = (
    store: Store<State, UnknownAction>,
  ): RequestInjectionManager<State, DispatchType> => {
    boundStore = store
    return manager
  }

  const beginRequest = (
    beginOptions: BeginRequestOptions<State, DispatchType> = {},
  ): RequestGeneration<State, DispatchType> => {
    if (beginOptions.store) {
      boundStore = beginOptions.store
    }
    const generation = new RequestGenerationImpl<State, DispatchType>({
      id: beginOptions.id,
      sequence: ++sequence,
      host,
      seedReducers: options.reducers,
      seedMiddleware: options.middleware,
      legacySeed: beginOptions.legacySeed,
      previousActive: active,
      live: beginOptions.live ?? false,
    })
    generations.add(generation)
    return generation
  }

  const rollbackActive = (): CommitResult | null => {
    if (active === baseGeneration) return null
    return active.rollback()
  }

  const dispose = async (): Promise<void> => {
    await Promise.allSettled(
      [...generations].map((generation) => generation.end()),
    )
    generations.clear()
  }

  manager = {
    reducer,
    middleware,
    baseGeneration,
    get activeGeneration() {
      return active
    },
    bind,
    beginRequest,
    rollbackActive,
    dispose,
  }

  return manager
}
