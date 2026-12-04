import type {
  Dispatch,
  Middleware,
  Reducer,
  ReducersMapObject,
  Store,
  UnknownAction,
} from 'redux'
import type { DynamicMiddlewareInstance } from '../dynamicMiddleware/types'

/**
 * A minimal slice-like object accepted by the scoped injection APIs.
 *
 * Both RTK `createSlice` results and RTK Query API instances satisfy this shape.
 * The reducer state is intentionally `any` at this boundary so slices with
 * concrete state types are accepted without variance friction; the manager's
 * `State` generic governs the store bridge and middleware compatibility.
 *
 * @public
 */
export interface InjectionSliceLike<ReducerPath extends string = string> {
  reducerPath: ReducerPath
  reducer: Reducer<any, any, any>
}

/**
 * A reducer map, or an array of slice-like objects (as accepted by
 * `combineSlices`).
 *
 * @public
 */
export type InjectionReducersInput =
  | ReducersMapObject<any, any, any>
  | ReadonlyArray<InjectionSliceLike<string>>

/**
 * Lifecycle status of a {@link RequestGeneration}.
 *
 * - `staging` – injections are being collected; nothing is visible to the store yet.
 * - `committed` – validation passed and this generation is the active path.
 * - `degraded` – validation or conversion failed; the generation was not activated.
 * - `rolled-back` – an activated generation was reverted at runtime.
 * - `ended` – the request finished; pending work was cancelled and resources released.
 *
 * @public
 */
export type InjectionGenerationStatus =
  | 'staging'
  | 'committed'
  | 'degraded'
  | 'rolled-back'
  | 'ended'

/**
 * Stable machine-readable codes describing why a request could not be applied
 * safely. A degradation is always explicit: the generation is never partially
 * committed.
 *
 * @public
 */
export type InjectionDegradationCode =
  | 'MODULE_LOAD_FAILED'
  | 'MODULE_CANCELLED'
  | 'REDUCER_CONFLICT'
  | 'MIDDLEWARE_INVALID'
  | 'UNSAFE_MIGRATION'
  | 'VALIDATION_FAILED'
  | 'GENERATION_ENDED'

/**
 * Details of an explicit degradation.
 *
 * @public
 */
export interface InjectionDegradation {
  code: InjectionDegradationCode
  message: string
  /** The idempotency key / reducer path / module key involved, when known. */
  key?: string
  /** The underlying error, if any. */
  cause?: unknown
  /** Aggregated issues when several checks failed. */
  issues?: InjectionDegradation[]
}

/**
 * Policy for conflicting reducer references or failed module loads.
 *
 * - `degrade` (default) – collect the problem, refuse to commit the whole
 *   generation, and leave the previous (base) path active. The request is
 *   marked `degraded` so the server can render an explicit fallback.
 * - `error` – `commit()` rejects with an {@link InjectionValidationError}.
 * - `override` – replace the conflicting reducer reference (equivalent to
 *   `overrideExisting: true` for every injection).
 *
 * @public
 */
export type InjectionConflictPolicy = 'degrade' | 'error' | 'override'

/**
 * Options for injecting a single slice/reducer.
 *
 * @public
 */
export interface InjectSliceConfig {
  /**
   * Allow replacing a reducer with a different reference at the same path.
   * Normally a conflict is recorded and the generation degrades.
   */
  overrideExisting?: boolean
  /**
   * Mount the reducer at this state path instead of the slice's own
   * `reducerPath` (mirrors `slice.injectInto(rootReducer, { reducerPath })`).
   * Idempotency is always keyed by the final mount path.
   */
  reducerPath?: string
}

/**
 * Options for {@link RequestGeneration.injectModule}.
 *
 * @public
 */
export interface InjectModuleOptions {
  /**
   * Stable idempotency key for the module. Repeated injections with the same
   * key share one load and apply their contents at most once. Defaults to a
   * stable key derived from the loader function reference.
   */
  key?: string
  /** Allow reducer references at existing paths to be replaced. */
  overrideExisting?: boolean
}

/**
 * The normalized shape of a lazily loaded route module.
 *
 * A dynamic `import()` namespace may provide any of these fields (including a
 * `default` export carrying one of the supported shapes).
 *
 * @public
 */
export interface InjectionModule<
  State = any,
  DispatchType extends Dispatch<UnknownAction> = Dispatch<UnknownAction>,
> {
  /** One or more slices to mount under their `reducerPath`. */
  slices?: ReadonlyArray<InjectionSliceLike<string>>
  /** A map of additional reducers keyed by state path. */
  reducers?: ReducersMapObject<any, any, any>
  /** Middleware to add to this generation's chain, in insertion order. */
  middleware?: ReadonlyArray<Middleware<any, State, DispatchType>>
  /**
   * Optional teardown called when the request generation ends (or rolls back
   * and is disposed). Use this to release subscriptions created by the
   * module, e.g. listener unsubscribes or `store.subscribe` handles.
   */
  dispose?: () => void | Promise<void>
}

/**
 * Result of injecting a module.
 *
 * @public
 */
export interface InjectedModuleHandle<ModuleShape = unknown> {
  /** The idempotency key. */
  key: string
  /** Whether the module was applied to the generation. */
  applied: boolean
  /** `true` when the load was skipped because the generation was ended/aborted. */
  cancelled: boolean
  /** The resolved module namespace/shape, when loaded. */
  module?: ModuleShape
  /** Degradation details when loading or applying failed. */
  degradation?: InjectionDegradation
}

/**
 * Result of a {@link RequestGeneration.commit} call.
 *
 * @public
 */
export interface CommitResult {
  /** `true` only when every check passed and the generation became active. */
  committed: boolean
  /** The generation status after the commit attempt. */
  status: InjectionGenerationStatus
  /** The generation id. */
  generationId: string
  /** Explicit degradation details when `committed` is `false`. */
  degradation: InjectionDegradation | null
}

/**
 * Options for {@link createRequestInjection}.
 *
 * @public
 */
export interface RequestInjectionOptions<
  State = any,
  DispatchType extends Dispatch<UnknownAction> = Dispatch<UnknownAction>,
> {
  /**
   * Static reducers seeded into every request generation. Accepts a reducer
   * map or an array of slice-like objects. These represent the application's
   * permanent root state and are never mutated by request injections.
   */
  reducers?: InjectionReducersInput

  /**
   * Static middleware seeded into every request generation's scoped chain, in
   * dispatch order. The store's own `middleware` configuration (e.g. RTK's
   * default middleware) remains the outer chain and is unaffected.
   */
  middleware?: ReadonlyArray<Middleware<any, State, DispatchType>>

  /**
   * Policy for reducer-reference conflicts. Defaults to `'degrade'`.
   */
  onConflict?: InjectionConflictPolicy

  /**
   * Policy for modules that fail to load or apply. Defaults to `'degrade'`.
   */
  onModuleError?: InjectionConflictPolicy

  /**
   * After a successful commit (or rollback to the base path), dispatch a
   * namespaced init action so newly mounted reducer keys receive their initial
   * state immediately. Defaults to `true`.
   */
  initializeState?: boolean

  /**
   * In development builds, log an error when a generation degrades. Defaults
   * to `true` when `process.env.NODE_ENV !== 'production'`.
   */
  logDegradation?: boolean

  /**
   * Optional callback invoked whenever a generation enters the `degraded`
   * state, with the explicit degradation report.
   */
  onDegrade?: (
    degradation: InjectionDegradation,
    generation: RequestGeneration<State, DispatchType>,
  ) => void

  /**
   * An existing legacy `createDynamicMiddleware()` instance to coexist with.
   * The scoped manager never reads or mutates its global registry; wiring both
   * meta-middlewares into the same store chain lets old and new injection
   * paths run side by side during migration.
   */
  legacyDynamicMiddleware?: DynamicMiddlewareInstance<State, DispatchType>
}

/**
 * A single request's injection generation, bound to a store instance via its
 * manager. All reducer/middleware/module state collected here is private to
 * this generation until a validated {@link RequestGeneration.commit}; ending
 * the generation cancels pending loads and releases tracked resources.
 *
 * @public
 */
export interface RequestGeneration<
  State = any,
  DispatchType extends Dispatch<UnknownAction> = Dispatch<UnknownAction>,
> {
  /** Stable unique id for this generation. */
  readonly id: string
  /** Monotonic per-manager sequence number (the "request generation"). */
  readonly sequence: number
  /** Current lifecycle status. */
  readonly status: InjectionGenerationStatus
  /** The active degradation report, if the generation degraded. */
  readonly degradation: InjectionDegradation | null
  /** Abort signal aborted when the generation ends or is rolled back. */
  readonly signal: AbortSignal
  /** Whether every injected module has settled (loaded/failed/cancelled). */
  readonly modulesSettled: Promise<void>

  /**
   * Inject a slice or slice-like object into this generation's reducer set.
   * Idempotent by `reducerPath` (or `config.key`): injecting the same reducer
   * reference twice is a no-op.
   */
  injectSlice(
    slice: InjectionSliceLike<string>,
    config?: InjectSliceConfig,
  ): this

  /**
   * Mount a plain reducer at an explicit state path. Idempotent by path.
   */
  injectReducer(
    reducerPath: string,
    reducer: Reducer<State, any, any>,
    config?: InjectSliceConfig,
  ): this

  /**
   * Add middleware to this generation's chain. Middleware are deduplicated by
   * function reference and keep insertion order, matching the semantics of
   * `createDynamicMiddleware`.
   */
  injectMiddleware(
    ...middlewares: Array<Middleware<any, State, DispatchType>>
  ): this

  /**
   * Lazily load and apply a route module. The loader may return an ES module
   * namespace or an {@link InjectionModule} shape. The load is tied to the
   * generation's abort signal: if the request ends before the loader settles,
   * the result is discarded and nothing is applied.
   */
  injectModule<ModuleShape = unknown>(
    loader: () => Promise<ModuleShape> | ModuleShape,
    options?: InjectModuleOptions,
  ): Promise<InjectedModuleHandle<ModuleShape>>

  /**
   * Register a disposable resource (e.g. an unsubscribe function returned by a
   * listener middleware or `store.subscribe`). All tracked disposers run when
   * the generation ends. Returns an unregister function.
   */
  trackDisposable(dispose: () => void | Promise<void>): () => void

  /**
   * Subscribe to the bound store. The subscription is automatically released
   * when the generation ends. Requires the manager to be bound to a store
   * (`createScopedStore` does this automatically; otherwise call
   * `injection.bind(store)`).
   */
  subscribe(listener: () => void): () => void

  /**
   * Validate the whole staged plan (conflicts, invalid middleware, settled
   * module loads) without activating anything.
   */
  validate(): Promise<{
    valid: boolean
    degradation: InjectionDegradation | null
  }>

  /**
   * Validate and, only if every check passes, atomically switch the store's
   * active path to this generation. Returns a {@link CommitResult}; with the
   * default `degrade` policy a failed plan resolves to a degraded result
   * instead of throwing or partially applying.
   */
  commit(): Promise<CommitResult>

  /**
   * Runtime rollback: if this generation is active, restore the path that was
   * active when the request began (normally the static base generation) and
   * re-initialize state. Does not require a process restart.
   */
  rollback(): CommitResult

  /**
   * End the request: abort unfinished module loads, release all tracked
   * subscriptions/disposables, and restore the previous active path if this
   * generation is active. Safe to call multiple times.
   */
  end(): Promise<void>
}

/**
 * The store-bound scoped injection coordinator created by
 * {@link createRequestInjection}.
 *
 * `reducer` and `middleware` are stable bridges intended to be wired into
 * `configureStore` once per store. Each `beginRequest()` call creates an
 * isolated generation; the bridges always delegate to the committed active
 * generation for that manager/store.
 *
 * @public
 */
export interface RequestInjectionManager<
  State = any,
  DispatchType extends Dispatch<UnknownAction> = Dispatch<UnknownAction>,
> {
  /**
   * Stable root reducer bridge. Pass as `configureStore({ reducer: injection.reducer })`.
   * Delegates to the active generation's combined reducer (or the static base).
   */
  readonly reducer: Reducer<State, UnknownAction, any>

  /**
   * Stable meta-middleware bridge. Place it in the store middleware chain
   * exactly where a `createDynamicMiddleware().middleware` would go.
   */
  readonly middleware: Middleware<{}, State, DispatchType>

  /** The static base generation, seeded from `options.reducers`/`options.middleware`. */
  readonly baseGeneration: RequestGeneration<State, DispatchType>

  /** The currently committed generation, or the base generation before any request. */
  readonly activeGeneration: RequestGeneration<State, DispatchType>

  /** Bind the manager to a concrete store instance (enables `generation.subscribe` and init dispatch). */
  bind(store: Store<State, UnknownAction>): this

  /**
   * Begin a new request generation. It is seeded from the static base sets,
   * never from the previous request's injections, so concurrent/sequential
   * requests on a shared store cannot see each other's modules.
   */
  beginRequest(
    options?: BeginRequestOptions<State, DispatchType>,
  ): RequestGeneration<State, DispatchType>

  /**
   * Roll back the currently active request generation to the base path.
   */
  rollbackActive(): CommitResult | null

  /**
   * End every generation owned by this manager and release all resources.
   */
  dispose(): Promise<void>
}

/**
 * Options for {@link RequestInjectionManager.beginRequest}.
 *
 * @public
 */
export interface BeginRequestOptions<
  State = any,
  DispatchType extends Dispatch<UnknownAction> = Dispatch<UnknownAction>,
> {
  /** Optional explicit generation id (otherwise a nanoid is generated). */
  id?: string
  /**
   * Bind the manager to this store for the lifetime of the request. Equivalent
   * to calling `manager.bind(store)`.
   */
  store?: Store<State, UnknownAction>
  /**
   * Start the generation in `'live'` mode: it becomes the active path
   * immediately and every injection is applied to the chain/reducer set as it
   * happens, matching classic browser dynamic injection ergonomics. In SSR
   * use the default staging mode plus `commit()`.
   */
  live?: boolean
  /**
   * Additional entries to seed this generation from a legacy global registry
   * snapshot (old public behavior coexistence). Entries are validated and
   * converted into scoped entries before the generation can commit; anything
   * unconverted forces an explicit `UNSAFE_MIGRATION` degradation.
   */
  legacySeed?: LegacyInjectionSeed<State, DispatchType>
}

/**
 * A snapshot of injections made through the legacy global APIs that should be
 * adopted into a scoped request generation during migration.
 *
 * @public
 */
export interface LegacyInjectionSeed<
  State = any,
  DispatchType extends Dispatch<UnknownAction> = Dispatch<UnknownAction>,
> {
  slices?: ReadonlyArray<InjectionSliceLike<string>>
  reducers?: ReducersMapObject<any, any, any>
  middleware?: ReadonlyArray<Middleware<any, State, DispatchType>>
}

/**
 * Error thrown when a generation commits with the `'error'` conflict/module
 * policy and one or more checks fail.
 *
 * @public
 */
export class InjectionValidationError extends Error {
  readonly degradation: InjectionDegradation
  constructor(degradation: InjectionDegradation) {
    super(degradation.message)
    this.name = 'InjectionValidationError'
    this.degradation = degradation
  }
}
