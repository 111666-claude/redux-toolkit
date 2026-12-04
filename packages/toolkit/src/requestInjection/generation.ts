import type {
  Dispatch,
  Middleware,
  MiddlewareAPI,
  Reducer,
  ReducersMapObject,
  UnknownAction,
} from 'redux'
import { combineReducers, compose } from '../reduxImports'
import { nanoid } from '../nanoid'
import { getOrInsertComputed } from '../utils'
import type {
  CommitResult,
  InjectionDegradation,
  InjectionDegradationCode,
  InjectionModule,
  InjectionSliceLike,
  InjectModuleOptions,
  InjectSliceConfig,
  InjectedModuleHandle,
  LegacyInjectionSeed,
  RequestGeneration,
  RequestInjectionOptions,
} from './types'
import { InjectionValidationError } from './types'

const noopReducer: Reducer<Record<string, unknown>> = (state = {}) => state

const loaderKeys = new WeakMap<Function, string>()

const getLoaderKey = (loader: Function): string =>
  getOrInsertComputed(loaderKeys, loader, () => `loader_${nanoid()}`)

const isSliceLike = (value: unknown): value is InjectionSliceLike =>
  !!value &&
  typeof value === 'object' &&
  typeof (value as InjectionSliceLike).reducerPath === 'string' &&
  typeof (value as InjectionSliceLike).reducer === 'function'

const degradation = (
  code: InjectionDegradationCode,
  message: string,
  key?: string,
  cause?: unknown,
  issues?: InjectionDegradation[],
): InjectionDegradation => ({ code, message, key, cause, issues })

interface ModuleRecord<ModuleShape = unknown> {
  key: string
  state: 'pending' | 'loaded' | 'failed' | 'cancelled'
  promise: Promise<InjectedModuleHandle<ModuleShape>>
  degradation?: InjectionDegradation
}

/**
 * Hooks the manager implements so a generation can drive activation,
 * initialization and reporting without importing the manager (avoiding a
 * cycle).
 *
 * @internal
 */
export interface GenerationHost<
  State = any,
  DispatchType extends Dispatch<UnknownAction> = Dispatch<UnknownAction>,
> {
  readonly options: RequestInjectionOptions<State, DispatchType>
  reportDegradation: (
    degradation: InjectionDegradation,
    generation: RequestGenerationImpl<State, DispatchType>,
  ) => void
  isActive: (generation: RequestGenerationImpl<State, DispatchType>) => boolean
  activate: (generation: RequestGenerationImpl<State, DispatchType>) => void
  restorePrevious: (
    generation: RequestGenerationImpl<State, DispatchType>,
  ) => void
  pokeInit: (generation: RequestGenerationImpl<State, DispatchType>) => void
  getStore: () => { subscribe(listener: () => void): () => void } | null
  unregister: (generation: RequestGenerationImpl<State, DispatchType>) => void
}

export interface GenerationInit<
  State = any,
  DispatchType extends Dispatch<UnknownAction> = Dispatch<UnknownAction>,
> {
  id?: string
  sequence: number
  host: GenerationHost<State, DispatchType>
  seedReducers?: RequestInjectionOptions<State, DispatchType>['reducers']
  seedMiddleware?: ReadonlyArray<Middleware<any, State, DispatchType>>
  legacySeed?: LegacyInjectionSeed<State, DispatchType>
  previousActive: RequestGenerationImpl<State, DispatchType> | null
  live?: boolean
  isBase?: boolean
}

/**
 * A private, request-scoped set of reducers and middleware with transactional
 * commit, abortable module loading and disposable resources.
 *
 * @internal
 */
export class RequestGenerationImpl<
  State = any,
  DispatchType extends Dispatch<UnknownAction> = Dispatch<UnknownAction>,
> implements RequestGeneration<State, DispatchType> {
  readonly id: string
  readonly sequence: number
  readonly signal: AbortSignal

  status: RequestGeneration['status'] = 'staging'
  degradation: InjectionDegradation | null = null

  readonly previousActive: RequestGenerationImpl<State, DispatchType> | null
  readonly isBase: boolean

  /** Bumped whenever the staged reducer/middleware sets change. */
  version = 0

  private readonly host: GenerationHost<State, DispatchType>
  private readonly abortController = new AbortController()

  private readonly reducerMap = new Map<string, Reducer>()
  private readonly middlewareList: Array<Middleware<any, State, DispatchType>> =
    []
  private readonly middlewareReferences = new Set<
    Middleware<any, State, DispatchType>
  >()
  private readonly moduleRecords = new Map<string, ModuleRecord>()
  private readonly modulePromises = new Set<Promise<unknown>>()
  private readonly disposers = new Set<() => void | Promise<void>>()
  private readonly issues: InjectionDegradation[] = []

  private combinedReducerCache: Reducer | null = null
  private combinedVersion = -1

  constructor(init: GenerationInit<State, DispatchType>) {
    this.id = init.id ?? nanoid()
    this.sequence = init.sequence
    this.host = init.host
    this.previousActive = init.previousActive
    this.isBase = init.isBase ?? false
    this.signal = this.abortController.signal

    this.seedReducers(init.seedReducers)
    if (init.seedMiddleware) {
      this.injectMiddleware(...init.seedMiddleware)
    }
    if (init.legacySeed) {
      this.seedLegacy(init.legacySeed)
    }

    if (init.live && !this.isBase) {
      // Live/browser mode: the generation is the active path immediately and
      // injections become visible on the next dispatch, matching the classic
      // dynamic injection ergonomics.
      this.status = 'committed'
      this.host.activate(this)
    }
  }

  get modulesSettled(): Promise<void> {
    return Promise.allSettled([...this.modulePromises]).then(() => undefined)
  }

  // ---------------------------------------------------------------------------
  // Reducer injection
  // ---------------------------------------------------------------------------

  private seedReducers(
    input: RequestInjectionOptions<State, DispatchType>['reducers'],
  ): void {
    if (!input) return
    if (Array.isArray(input)) {
      for (const slice of input) {
        this.addReducer(slice.reducerPath, slice.reducer, {})
      }
    } else {
      for (const [path, reducer] of Object.entries(input)) {
        this.addReducer(path, reducer as Reducer, {})
      }
    }
  }

  private seedLegacy(seed: LegacyInjectionSeed<State, DispatchType>): void {
    if (seed.slices) {
      for (const slice of seed.slices) {
        if (!isSliceLike(slice)) {
          this.issues.push(
            degradation(
              'UNSAFE_MIGRATION',
              'A legacy slice seed entry is not a valid { reducerPath, reducer } object and cannot be converted into a scoped reducer.',
              typeof (slice as any)?.reducerPath === 'string'
                ? (slice as any).reducerPath
                : undefined,
            ),
          )
          continue
        }
        this.addReducer(slice.reducerPath, slice.reducer, {})
      }
    }
    if (seed.reducers) {
      for (const [path, reducer] of Object.entries(seed.reducers)) {
        if (typeof reducer !== 'function') {
          this.issues.push(
            degradation(
              'UNSAFE_MIGRATION',
              `Legacy reducer seed at path "${path}" is not a function and cannot be converted.`,
              path,
            ),
          )
          continue
        }
        this.addReducer(path, reducer as Reducer, {})
      }
    }
    if (seed.middleware) {
      for (const mw of seed.middleware) {
        if (typeof mw !== 'function') {
          this.issues.push(
            degradation(
              'UNSAFE_MIGRATION',
              'A legacy middleware seed entry is not a function and cannot be converted.',
            ),
          )
          continue
        }
        this.injectMiddleware(mw)
      }
    }
  }

  injectSlice(
    slice: InjectionSliceLike<string>,
    config: InjectSliceConfig = {},
  ): this {
    const path = config.reducerPath ?? slice.reducerPath
    this.addReducer(path, slice.reducer, config)
    return this
  }

  injectReducer(
    reducerPath: string,
    reducer: Reducer<State, any, any>,
    config: InjectSliceConfig = {},
  ): this {
    this.addReducer(reducerPath, reducer, config)
    return this
  }

  private addReducer(
    path: string,
    reducer: Reducer | undefined | null,
    config: InjectSliceConfig,
  ): void {
    if (this.status === 'ended') {
      this.issues.push(
        degradation(
          'GENERATION_ENDED',
          `Cannot inject reducer "${path}" into a generation that has already ended.`,
          path,
        ),
      )
      return
    }

    if (typeof reducer !== 'function') {
      this.issues.push(
        degradation(
          'VALIDATION_FAILED',
          `The reducer for path "${path}" must be a function.`,
          path,
        ),
      )
      return
    }

    const existing = this.reducerMap.get(path)
    if (existing) {
      // Idempotent: the exact same reducer reference is a no-op.
      if (existing === reducer) return

      const policy = this.host.options.onConflict ?? 'degrade'
      const shouldOverride =
        config.overrideExisting === true || policy === 'override'

      if (!shouldOverride) {
        this.issues.push(
          degradation(
            'REDUCER_CONFLICT',
            `A different reducer is already mounted at path "${path}". ` +
              `Inject with \`overrideExisting: true\`, use the 'override' conflict policy, ` +
              `or remove the duplicate injection. The generation will degrade and nothing will be committed.`,
            path,
          ),
        )
        return
      }
    }

    this.reducerMap.set(path, reducer)
    this.bump()
  }

  // ---------------------------------------------------------------------------
  // Middleware injection
  // ---------------------------------------------------------------------------

  injectMiddleware(
    ...middlewares: Array<Middleware<any, State, DispatchType>>
  ): this {
    if (this.status === 'ended') {
      for (const mw of middlewares) {
        this.issues.push(
          degradation(
            'GENERATION_ENDED',
            'Cannot inject middleware into a generation that has already ended.',
            typeof mw === 'function' ? mw.name || undefined : undefined,
          ),
        )
      }
      return this
    }

    for (const middleware of middlewares) {
      if (typeof middleware !== 'function') {
        this.issues.push(
          degradation(
            'MIDDLEWARE_INVALID',
            'Each middleware provided must be a function.',
          ),
        )
        continue
      }
      // Idempotent by reference; insertion order is preserved on first addition.
      if (this.middlewareReferences.has(middleware)) continue
      this.middlewareReferences.add(middleware)
      this.middlewareList.push(middleware)
    }
    this.bump()
    return this
  }

  /**
   * Compose this generation's private middleware set over `next` for the
   * store's middleware API. The result is cached until the set changes.
   *
   * @internal
   */
  composeChain(
    api: MiddlewareAPI<DispatchType, State>,
    next: Dispatch,
  ): Dispatch {
    // Each middleware is first instantiated with the store API, yielding a
    // `(next) => (action) => ...` layer. Compose the layers and only then
    // wire the bridge's downstream `next` exactly once (same composition
    // semantics as `createDynamicMiddleware`). Redux's own Middleware types
    // erase action variance at this boundary, so the composition is handled
    // with `any` exactly as in `dynamicMiddleware`.
    const layers = this.middlewareList.map((middleware) =>
      middleware(api as any),
    )
    return compose(...layers)(next as any) as Dispatch
  }

  /**
   * Build (and cache) the combined reducer over this generation's private
   * reducer map.
   *
   * @internal
   */
  getCombinedReducer(): Reducer {
    if (!this.combinedReducerCache || this.combinedVersion !== this.version) {
      if (this.reducerMap.size === 0) {
        this.combinedReducerCache = noopReducer as Reducer
      } else {
        const map = Object.fromEntries(
          this.reducerMap.entries(),
        ) as ReducersMapObject
        this.combinedReducerCache = combineReducers(map) as Reducer
      }
      this.combinedVersion = this.version
    }
    return this.combinedReducerCache
  }

  /**
   * The mount paths currently owned by this generation's reducer set, in
   * insertion order.
   *
   * @internal
   */
  getReducerKeys(): string[] {
    return [...this.reducerMap.keys()]
  }

  // ---------------------------------------------------------------------------
  // Module loading
  // ---------------------------------------------------------------------------

  injectModule<ModuleShape = unknown>(
    loader: () => Promise<ModuleShape> | ModuleShape,
    options: InjectModuleOptions = {},
  ): Promise<InjectedModuleHandle<ModuleShape>> {
    const key = options.key ?? getLoaderKey(loader as Function)

    const existing = this.moduleRecords.get(key) as
      | ModuleRecord<ModuleShape>
      | undefined
    if (existing) {
      // Repeated injection of the same module is idempotent: share the load
      // and the resulting handle instead of loading/applying twice.
      return existing.promise as Promise<InjectedModuleHandle<ModuleShape>>
    }

    const record: ModuleRecord<ModuleShape> = {
      key,
      state: 'pending',
      promise: undefined as unknown as Promise<
        InjectedModuleHandle<ModuleShape>
      >,
    }
    this.moduleRecords.set(key, record as ModuleRecord)

    const promise = (async (): Promise<InjectedModuleHandle<ModuleShape>> => {
      let moduleShape: ModuleShape
      try {
        moduleShape = await loader()
      } catch (cause) {
        record.state = 'failed'
        const report = degradation(
          'MODULE_LOAD_FAILED',
          `Failed to load injection module "${key}": ${errorMessage(cause)}`,
          key,
          cause,
        )
        record.degradation = report
        this.issues.push(report)
        return { key, applied: false, cancelled: false, degradation: report }
      }

      if (this.signal.aborted || this.status === 'ended') {
        record.state = 'cancelled'
        const report = degradation(
          'MODULE_CANCELLED',
          `Injection module "${key}" settled after its request generation ended; its contents were discarded.`,
          key,
        )
        record.degradation = report
        return { key, applied: false, cancelled: true, module: moduleShape }
      }

      try {
        this.applyModuleShape(moduleShape as InjectionModule, key, options)
        record.state = 'loaded'
        return { key, applied: true, cancelled: false, module: moduleShape }
      } catch (cause) {
        record.state = 'failed'
        const report = degradation(
          'MODULE_LOAD_FAILED',
          `Failed to apply injection module "${key}": ${errorMessage(cause)}`,
          key,
          cause,
        )
        record.degradation = report
        this.issues.push(report)
        return { key, applied: false, cancelled: false, degradation: report }
      }
    })()

    record.promise = promise
    this.modulePromises.add(promise)
    promise.finally(() => this.modulePromises.delete(promise))
    return promise
  }

  private applyModuleShape(
    moduleShape: unknown,
    key: string,
    options: InjectModuleOptions,
  ): void {
    const shapes: InjectionModule<State, DispatchType>[] = []

    if (isSliceLike(moduleShape)) {
      shapes.push({ slices: [moduleShape] })
    } else if (moduleShape && typeof moduleShape === 'object') {
      const candidate = moduleShape as InjectionModule<State, DispatchType> & {
        default?: unknown
      }
      if (candidate.default) {
        if (isSliceLike(candidate.default)) {
          shapes.push({ slices: [candidate.default] })
        } else if (typeof candidate.default === 'object') {
          shapes.push(candidate.default as InjectionModule<State, DispatchType>)
        }
      }
      if (
        candidate.slices ||
        candidate.reducers ||
        candidate.middleware ||
        typeof candidate.dispose === 'function'
      ) {
        shapes.push(candidate)
      }
    } else {
      throw new Error(
        `Injection module "${key}" must export a slice, an InjectionModule shape, or a namespace with slices/reducers/middleware.`,
      )
    }

    for (const shape of shapes) {
      for (const slice of shape.slices ?? []) {
        this.addReducer(slice.reducerPath, slice.reducer, {
          overrideExisting: options.overrideExisting,
        })
      }
      for (const [path, reducer] of Object.entries(shape.reducers ?? {})) {
        this.addReducer(path, reducer as Reducer, {
          overrideExisting: options.overrideExisting,
        })
      }
      if (shape.middleware && shape.middleware.length) {
        this.injectMiddleware(...shape.middleware)
      }
      if (typeof shape.dispose === 'function') {
        const dispose = shape.dispose
        this.trackDisposable(() => dispose())
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Disposables / subscriptions
  // ---------------------------------------------------------------------------

  trackDisposable(dispose: () => void | Promise<void>): () => void {
    if (this.status === 'ended') {
      // Best-effort immediate release if registration happens after end.
      void this.runDisposer(dispose)
      return () => undefined
    }
    this.disposers.add(dispose)
    return () => {
      this.disposers.delete(dispose)
    }
  }

  subscribe(listener: () => void): () => void {
    const store = this.host.getStore()
    if (!store) {
      throw new Error(
        'RequestGeneration.subscribe requires the injection manager to be bound to a store. ' +
          'Use createScopedStore(), or call injection.bind(store) before beginRequest().',
      )
    }
    const unsubscribe = store.subscribe(listener)
    return this.trackDisposable(() => unsubscribe())
  }

  // ---------------------------------------------------------------------------
  // Validation / commit / rollback / end
  // ---------------------------------------------------------------------------

  async validate(): Promise<{
    valid: boolean
    degradation: InjectionDegradation | null
  }> {
    await this.modulesSettled
    const report = this.buildValidationReport()
    return { valid: report === null, degradation: report }
  }

  private buildValidationReport(): InjectionDegradation | null {
    if (this.issues.length === 0) return null
    if (this.issues.length === 1) return this.issues[0]
    return degradation(
      'VALIDATION_FAILED',
      `Request generation ${this.id} failed validation with ${this.issues.length} issue(s).`,
      undefined,
      undefined,
      this.issues,
    )
  }

  async commit(): Promise<CommitResult> {
    if (this.status === 'ended') {
      const report =
        this.degradation ??
        degradation(
          'GENERATION_ENDED',
          `Generation ${this.id} has already ended and cannot be committed.`,
        )
      this.degradation = report
      return this.result(false, report)
    }

    await this.modulesSettled

    // A request may have ended (and aborted its signal) while module loads
    // were settling. Never re-activate a disposed generation.
    if (this.signal.aborted) {
      const report =
        this.degradation ??
        degradation(
          'GENERATION_ENDED',
          `Generation ${this.id} ended before commit completed.`,
        )
      this.degradation = report
      this.status = 'ended'
      return this.result(false, report)
    }

    const report = this.buildValidationReport()
    if (report) {
      this.degradation = report
      this.status = 'degraded'
      this.host.reportDegradation(report, this)

      // The 'error' policies opt into a thrown aggregated error; the default
      // 'degrade' policies return an explicit degraded result instead.
      const moduleIssues = this.issues.filter(
        (issue) =>
          issue.code === 'MODULE_LOAD_FAILED' ||
          issue.code === 'MODULE_CANCELLED',
      )
      const otherIssues = this.issues.filter(
        (issue) => !moduleIssues.includes(issue),
      )
      const throwOnModuleError =
        this.host.options.onModuleError === 'error' && moduleIssues.length > 0
      const throwOnConflict =
        this.host.options.onConflict === 'error' && otherIssues.length > 0

      if (throwOnModuleError || throwOnConflict) {
        throw new InjectionValidationError(report)
      }
      return this.result(false, report)
    }

    // Full validation passed: build the final reducer set, then switch the
    // active path atomically. No partial state is ever exposed before this.
    this.getCombinedReducer()
    this.degradation = null
    this.status = 'committed'
    this.host.activate(this)
    this.host.pokeInit(this)
    return this.result(true, null)
  }

  rollback(): CommitResult {
    if (this.status === 'ended') {
      const report =
        this.degradation ??
        degradation(
          'GENERATION_ENDED',
          `Generation ${this.id} has already ended.`,
        )
      return this.result(false, report)
    }

    if (this.host.isActive(this)) {
      this.host.restorePrevious(this)
    }
    this.status = 'rolled-back'
    return this.result(false, null)
  }

  async end(): Promise<void> {
    if (this.status === 'ended') return

    // Cancel all in-flight module loads conceptually: late resolutions are
    // discarded by the injectModule continuation.
    this.abortController.abort()

    if (this.host.isActive(this)) {
      this.host.restorePrevious(this)
    }

    const disposers = [...this.disposers]
    this.disposers.clear()
    await Promise.allSettled(
      disposers.map((dispose) => this.runDisposer(dispose)),
    )

    this.moduleRecords.clear()
    this.reducerMap.clear()
    this.middlewareList.length = 0
    this.middlewareReferences.clear()
    this.combinedReducerCache = null
    this.status = 'ended'
    this.host.unregister(this)
  }

  private async runDisposer(
    dispose: () => void | Promise<void>,
  ): Promise<void> {
    try {
      await dispose()
    } catch (cause) {
      if (
        typeof process !== 'undefined' &&
        process.env?.NODE_ENV !== 'production'
      ) {
        // eslint-disable-next-line no-console
        console.error(
          `[requestInjection] a disposer for generation ${this.id} threw:`,
          cause,
        )
      }
    }
  }

  private bump(): void {
    this.version++
  }

  private result(
    committed: boolean,
    degradationReport: InjectionDegradation | null,
  ): CommitResult {
    return {
      committed,
      status: this.status,
      generationId: this.id,
      degradation: degradationReport,
    }
  }
}

function errorMessage(cause: unknown): string {
  if (cause instanceof Error) return cause.message
  if (typeof cause === 'string') return cause
  try {
    return JSON.stringify(cause)
  } catch {
    return String(cause)
  }
}
