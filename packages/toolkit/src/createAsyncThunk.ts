import type { Dispatch, UnknownAction } from 'redux'
import type { ThunkDispatch } from 'redux-thunk'
import type { ActionCreatorWithPreparedPayload } from './createAction'
import { createAction } from './createAction'
import { isAnyOf } from './matchers'
import { nanoid } from './nanoid'
import { getOrInsertComputed } from './utils'
import type {
  FallbackIfUnknown,
  Id,
  IsAny,
  IsUnknown,
  SafePromise,
} from './tsHelpers'

export type BaseThunkAPI<
  S,
  E,
  D extends Dispatch = Dispatch,
  RejectedValue = unknown,
  RejectedMeta = unknown,
  FulfilledMeta = unknown,
> = {
  dispatch: D
  getState: () => S
  extra: E
  requestId: string
  signal: AbortSignal
  abort: (reason?: string) => void
  rejectWithValue: IsUnknown<
    RejectedMeta,
    (value: RejectedValue) => RejectWithValue<RejectedValue, RejectedMeta>,
    (
      value: RejectedValue,
      meta: RejectedMeta,
    ) => RejectWithValue<RejectedValue, RejectedMeta>
  >
  fulfillWithValue: IsUnknown<
    FulfilledMeta,
    <FulfilledValue>(value: FulfilledValue) => FulfilledValue,
    <FulfilledValue>(
      value: FulfilledValue,
      meta: FulfilledMeta,
    ) => FulfillWithMeta<FulfilledValue, FulfilledMeta>
  >
}

/**
 * @public
 */
export interface SerializedError {
  name?: string
  message?: string
  stack?: string
  code?: string
}

const commonProperties: Array<keyof SerializedError> = [
  'name',
  'message',
  'stack',
  'code',
]

class RejectWithValue<Payload, RejectedMeta> {
  /*
  type-only property to distinguish between RejectWithValue and FulfillWithMeta
  does not exist at runtime
  */
  private readonly _type!: 'RejectWithValue'
  constructor(
    public readonly payload: Payload,
    public readonly meta: RejectedMeta,
  ) {}
}

class FulfillWithMeta<Payload, FulfilledMeta> {
  /*
  type-only property to distinguish between RejectWithValue and FulfillWithMeta
  does not exist at runtime
  */
  private readonly _type!: 'FulfillWithMeta'
  constructor(
    public readonly payload: Payload,
    public readonly meta: FulfilledMeta,
  ) {}
}

/**
 * Serializes an error into a plain object.
 * Reworked from https://github.com/sindresorhus/serialize-error
 *
 * @public
 */
export const miniSerializeError = (value: any): SerializedError => {
  if (typeof value === 'object' && value !== null) {
    const simpleError: SerializedError = {}
    for (const property of commonProperties) {
      if (typeof value[property] === 'string') {
        simpleError[property] = value[property]
      }
    }

    return simpleError
  }

  return { message: String(value) }
}

export type AsyncThunkConfig = {
  state?: unknown
  dispatch?: ThunkDispatch<unknown, unknown, UnknownAction>
  extra?: unknown
  rejectValue?: unknown
  serializedErrorType?: unknown
  pendingMeta?: unknown
  fulfilledMeta?: unknown
  rejectedMeta?: unknown
}

export type GetState<ThunkApiConfig> = ThunkApiConfig extends {
  state: infer State
}
  ? State
  : unknown

type GetExtra<ThunkApiConfig> = ThunkApiConfig extends { extra: infer Extra }
  ? Extra
  : unknown
type GetDispatch<ThunkApiConfig> = ThunkApiConfig extends {
  dispatch: infer Dispatch
}
  ? FallbackIfUnknown<
      Dispatch,
      ThunkDispatch<
        GetState<ThunkApiConfig>,
        GetExtra<ThunkApiConfig>,
        UnknownAction
      >
    >
  : ThunkDispatch<
      GetState<ThunkApiConfig>,
      GetExtra<ThunkApiConfig>,
      UnknownAction
    >

export type GetThunkAPI<ThunkApiConfig> = BaseThunkAPI<
  GetState<ThunkApiConfig>,
  GetExtra<ThunkApiConfig>,
  GetDispatch<ThunkApiConfig>,
  GetRejectValue<ThunkApiConfig>,
  GetRejectedMeta<ThunkApiConfig>,
  GetFulfilledMeta<ThunkApiConfig>
>

type GetRejectValue<ThunkApiConfig> = ThunkApiConfig extends {
  rejectValue: infer RejectValue
}
  ? RejectValue
  : unknown

type GetPendingMeta<ThunkApiConfig> = ThunkApiConfig extends {
  pendingMeta: infer PendingMeta
}
  ? PendingMeta
  : unknown

type GetFulfilledMeta<ThunkApiConfig> = ThunkApiConfig extends {
  fulfilledMeta: infer FulfilledMeta
}
  ? FulfilledMeta
  : unknown

type GetRejectedMeta<ThunkApiConfig> = ThunkApiConfig extends {
  rejectedMeta: infer RejectedMeta
}
  ? RejectedMeta
  : unknown

type GetSerializedErrorType<ThunkApiConfig> = ThunkApiConfig extends {
  serializedErrorType: infer GetSerializedErrorType
}
  ? GetSerializedErrorType
  : SerializedError

type MaybePromise<T> = T | Promise<T> | (T extends any ? Promise<T> : never)

/**
 * A type describing the return value of the `payloadCreator` argument to `createAsyncThunk`.
 * Might be useful for wrapping `createAsyncThunk` in custom abstractions.
 *
 * @public
 */
export type AsyncThunkPayloadCreatorReturnValue<
  Returned,
  ThunkApiConfig extends AsyncThunkConfig,
> = MaybePromise<
  | IsUnknown<
      GetFulfilledMeta<ThunkApiConfig>,
      Returned,
      FulfillWithMeta<Returned, GetFulfilledMeta<ThunkApiConfig>>
    >
  | RejectWithValue<
      GetRejectValue<ThunkApiConfig>,
      GetRejectedMeta<ThunkApiConfig>
    >
>
/**
 * A type describing the `payloadCreator` argument to `createAsyncThunk`.
 * Might be useful for wrapping `createAsyncThunk` in custom abstractions.
 *
 * @public
 */
export type AsyncThunkPayloadCreator<
  Returned,
  ThunkArg = void,
  ThunkApiConfig extends AsyncThunkConfig = {},
> = (
  arg: ThunkArg,
  thunkAPI: GetThunkAPI<ThunkApiConfig>,
) => AsyncThunkPayloadCreatorReturnValue<Returned, ThunkApiConfig>

/**
 * A ThunkAction created by `createAsyncThunk`.
 * Dispatching it returns a Promise for either a
 * fulfilled or rejected action.
 * Also, the returned value contains an `abort()` method
 * that allows the asyncAction to be cancelled from the outside.
 *
 * @public
 */
export type AsyncThunkAction<
  Returned,
  ThunkArg,
  ThunkApiConfig extends AsyncThunkConfig,
> = (
  dispatch: NonNullable<GetDispatch<ThunkApiConfig>>,
  getState: () => GetState<ThunkApiConfig>,
  extra: GetExtra<ThunkApiConfig>,
) => AsyncThunkPromise<Returned, ThunkArg, ThunkApiConfig>

/**
 * The promise returned by dispatching an async thunk action.
 * It resolves to the final fulfilled or rejected action, and has
 * `abort()`, `requestId`, `arg` and `unwrap()` attached.
 *
 * @public
 */
export type AsyncThunkPromise<
  Returned,
  ThunkArg,
  ThunkApiConfig extends AsyncThunkConfig,
> = SafePromise<
  | ReturnType<AsyncThunkFulfilledActionCreator<Returned, ThunkArg>>
  | ReturnType<AsyncThunkRejectedActionCreator<ThunkArg, ThunkApiConfig>>
> & {
  abort: (reason?: string) => void
  requestId: string
  arg: ThunkArg
  unwrap: () => Promise<Returned>
}

/**
 * Config provided when calling the async thunk action creator.
 */
export interface AsyncThunkDispatchConfig {
  /**
   * An external `AbortSignal` that will be tracked by the internal `AbortSignal`.
   */
  signal?: AbortSignal
}

type AsyncThunkActionCreator<
  Returned,
  ThunkArg,
  ThunkApiConfig extends AsyncThunkConfig,
> = IsAny<
  ThunkArg,
  // any handling
  (
    arg: ThunkArg,
    config?: AsyncThunkDispatchConfig,
  ) => AsyncThunkAction<Returned, ThunkArg, ThunkApiConfig>,
  // unknown handling
  unknown extends ThunkArg
    ? (
        arg: ThunkArg,
        config?: AsyncThunkDispatchConfig,
      ) => AsyncThunkAction<Returned, ThunkArg, ThunkApiConfig> // argument not specified or specified as void or undefined
    : [ThunkArg] extends [void] | [undefined]
      ? (
          arg?: undefined,
          config?: AsyncThunkDispatchConfig,
        ) => AsyncThunkAction<Returned, ThunkArg, ThunkApiConfig> // argument contains void
      : [void] extends [ThunkArg] // make optional
        ? (
            arg?: ThunkArg,
            config?: AsyncThunkDispatchConfig,
          ) => AsyncThunkAction<Returned, ThunkArg, ThunkApiConfig> // argument contains undefined
        : [undefined] extends [ThunkArg]
          ? WithStrictNullChecks<
              // with strict nullChecks: make optional
              (
                arg?: ThunkArg,
                config?: AsyncThunkDispatchConfig,
              ) => AsyncThunkAction<Returned, ThunkArg, ThunkApiConfig>,
              // without strict null checks this will match everything, so don't make it optional
              (
                arg: ThunkArg,
                config?: AsyncThunkDispatchConfig,
              ) => AsyncThunkAction<Returned, ThunkArg, ThunkApiConfig>
            > // default case: normal argument
          : (
              arg: ThunkArg,
              config?: AsyncThunkDispatchConfig,
            ) => AsyncThunkAction<Returned, ThunkArg, ThunkApiConfig>
>

/**
 * Options object for `createAsyncThunk`.
 *
 * @public
 */
export type AsyncThunkOptions<
  ThunkArg = void,
  ThunkApiConfig extends AsyncThunkConfig = {},
> = {
  /**
   * A method to control whether the asyncThunk should be executed. Has access to the
   * `arg`, `api.getState()` and `api.extra` arguments.
   *
   * @returns `false` if it should be skipped
   */
  condition?(
    arg: ThunkArg,
    api: Pick<GetThunkAPI<ThunkApiConfig>, 'getState' | 'extra'>,
  ): MaybePromise<boolean | undefined>
  /**
   * If `condition` returns `false`, the asyncThunk will be skipped.
   * This option allows you to control whether a `rejected` action with `meta.condition == false`
   * will be dispatched or not.
   *
   * @default `false`
   */
  dispatchConditionRejection?: boolean

  serializeError?: (x: unknown) => GetSerializedErrorType<ThunkApiConfig>

  /**
   * A function to use when generating the `requestId` for the request sequence.
   *
   * @default `nanoid`
   */
  idGenerator?: (arg: ThunkArg) => string

  /**
   * Returns a key identifying requests that share the same underlying work.
   * Dispatches returning the same key while a request is still in flight join
   * that request instead of starting a new payload creator. Every waiter keeps
   * its own `requestId`, `abort()`, promise and dispatched actions, but the
   * payload creator, condition and pending counters run only once for the whole
   * shared request.
   *
   * Returning `undefined` (the default) means the dispatch is never shared.
   */
  requestKey?: (arg: ThunkArg) => string | undefined

  /**
   * Aborts the request automatically after this many milliseconds unless it has
   * already settled. A timeout is reported as a `rejected` action whose error
   * has the name `TimeoutError`, keeping it distinguishable from an explicit
   * abort (`AbortError`) and a business rejection from the payload creator.
   */
  timeout?: number
} & IsUnknown<
  GetPendingMeta<ThunkApiConfig>,
  {
    /**
     * A method to generate additional properties to be added to `meta` of the pending action.
     *
     * Using this optional overload will not modify the types correctly, this overload is only in place to support JavaScript users.
     * Please use the `ThunkApiConfig` parameter `pendingMeta` to get access to a correctly typed overload
     */
    getPendingMeta?(
      base: {
        arg: ThunkArg
        requestId: string
      },
      api: Pick<GetThunkAPI<ThunkApiConfig>, 'getState' | 'extra'>,
    ): GetPendingMeta<ThunkApiConfig>
  },
  {
    /**
     * A method to generate additional properties to be added to `meta` of the pending action.
     */
    getPendingMeta(
      base: {
        arg: ThunkArg
        requestId: string
      },
      api: Pick<GetThunkAPI<ThunkApiConfig>, 'getState' | 'extra'>,
    ): GetPendingMeta<ThunkApiConfig>
  }
>

export type AsyncThunkPendingActionCreator<
  ThunkArg,
  ThunkApiConfig = {},
> = ActionCreatorWithPreparedPayload<
  [string, ThunkArg, GetPendingMeta<ThunkApiConfig>?],
  undefined,
  string,
  never,
  {
    arg: ThunkArg
    requestId: string
    requestStatus: 'pending'
  } & GetPendingMeta<ThunkApiConfig>
>

export type AsyncThunkRejectedActionCreator<
  ThunkArg,
  ThunkApiConfig = {},
> = ActionCreatorWithPreparedPayload<
  [
    Error | null,
    string,
    ThunkArg,
    GetRejectValue<ThunkApiConfig>?,
    GetRejectedMeta<ThunkApiConfig>?,
  ],
  GetRejectValue<ThunkApiConfig> | undefined,
  string,
  GetSerializedErrorType<ThunkApiConfig>,
  {
    arg: ThunkArg
    requestId: string
    requestStatus: 'rejected'
    aborted: boolean
    condition: boolean
  } & (
    | ({ rejectedWithValue: false } & {
        [K in keyof GetRejectedMeta<ThunkApiConfig>]?: undefined
      })
    | ({ rejectedWithValue: true } & GetRejectedMeta<ThunkApiConfig>)
  )
>

export type AsyncThunkFulfilledActionCreator<
  Returned,
  ThunkArg,
  ThunkApiConfig = {},
> = ActionCreatorWithPreparedPayload<
  [Returned, string, ThunkArg, GetFulfilledMeta<ThunkApiConfig>?],
  Returned,
  string,
  never,
  {
    arg: ThunkArg
    requestId: string
    requestStatus: 'fulfilled'
  } & GetFulfilledMeta<ThunkApiConfig>
>

/**
 * A type describing the return value of `createAsyncThunk`.
 * Might be useful for wrapping `createAsyncThunk` in custom abstractions.
 *
 * @public
 */
export type AsyncThunk<
  Returned,
  ThunkArg,
  ThunkApiConfig extends AsyncThunkConfig,
> = AsyncThunkActionCreator<Returned, ThunkArg, ThunkApiConfig> & {
  pending: AsyncThunkPendingActionCreator<ThunkArg, ThunkApiConfig>
  rejected: AsyncThunkRejectedActionCreator<ThunkArg, ThunkApiConfig>
  fulfilled: AsyncThunkFulfilledActionCreator<
    Returned,
    ThunkArg,
    ThunkApiConfig
  >
  // matchSettled?
  settled: (
    action: any,
  ) => action is ReturnType<
    | AsyncThunkRejectedActionCreator<ThunkArg, ThunkApiConfig>
    | AsyncThunkFulfilledActionCreator<Returned, ThunkArg, ThunkApiConfig>
  >
  typePrefix: string
}

export type OverrideThunkApiConfigs<OldConfig, NewConfig> = Id<
  NewConfig & Omit<OldConfig, keyof NewConfig>
>

export type CreateAsyncThunkFunction<
  CurriedThunkApiConfig extends AsyncThunkConfig,
> = {
  /**
   *
   * @param typePrefix
   * @param payloadCreator
   * @param options
   *
   * @public
   */
  // separate signature without `AsyncThunkConfig` for better inference
  <Returned, ThunkArg = void>(
    typePrefix: string,
    payloadCreator: AsyncThunkPayloadCreator<
      Returned,
      ThunkArg,
      CurriedThunkApiConfig
    >,
    options?: AsyncThunkOptions<ThunkArg, CurriedThunkApiConfig>,
  ): AsyncThunk<Returned, ThunkArg, CurriedThunkApiConfig>

  /**
   *
   * @param typePrefix
   * @param payloadCreator
   * @param options
   *
   * @public
   */
  <Returned, ThunkArg, ThunkApiConfig extends AsyncThunkConfig>(
    typePrefix: string,
    payloadCreator: AsyncThunkPayloadCreator<
      Returned,
      ThunkArg,
      OverrideThunkApiConfigs<CurriedThunkApiConfig, ThunkApiConfig>
    >,
    options?: AsyncThunkOptions<
      ThunkArg,
      OverrideThunkApiConfigs<CurriedThunkApiConfig, ThunkApiConfig>
    >,
  ): AsyncThunk<
    Returned,
    ThunkArg,
    OverrideThunkApiConfigs<CurriedThunkApiConfig, ThunkApiConfig>
  >
}

type CreateAsyncThunk<CurriedThunkApiConfig extends AsyncThunkConfig> =
  CreateAsyncThunkFunction<CurriedThunkApiConfig> & {
    withTypes<ThunkApiConfig extends AsyncThunkConfig>(): CreateAsyncThunk<
      OverrideThunkApiConfigs<CurriedThunkApiConfig, ThunkApiConfig>
    >
  }

const externalAbortMessage = 'External signal was aborted'
const timeoutAbortMessage = 'The operation was aborted due to timeout'

/**
 * One in-flight request, possibly shared between several dispatches (the
 * leader plus its followers). `ownerGeneration` is the generation that owned
 * this request's key when it started. A shared request only commits while that
 * generation is still current, so a result arriving after a newer generation
 * took the key cannot overwrite it. `settled` always resolves once the work
 * finishes, so every follower waiting on it is released rather than hanging.
 */
interface InflightRequest {
  ownerGeneration: number
  abortController: AbortController
  abortReason: string | undefined
  timedOut: boolean
  settled: Promise<object>
  /** Resolves `settled` and releases the request's timer. Called exactly once. */
  resolveSettled: (action: object) => void
  abort: (reason?: string) => void
  clearTimeout: () => void
}

/**
 * Per-store bookkeeping. The thunk middleware passes the same `getState` to
 * every thunk dispatched through one store, so it is a stable identity to key
 * on without storing anything global. Each `requestKey` maps to at most one
 * in-flight request and tracks the generation that currently owns it. Entries
 * are deleted as requests settle, so repeated dispatches cannot accumulate
 * records or timers.
 */
interface ThunkRegistry {
  /** The generation that currently owns each shared key. */
  ownerGeneration: Map<string, number>
  /** Monotonic generation counter, bumped once per dispatch on this store. */
  generation: number
  /** Shared requests keyed by the user-provided `requestKey`. */
  inflight: Map<string, InflightRequest>
}

export const createAsyncThunk = /* @__PURE__ */ (() => {
  function createAsyncThunk<
    Returned,
    ThunkArg,
    ThunkApiConfig extends AsyncThunkConfig,
  >(
    typePrefix: string,
    payloadCreator: AsyncThunkPayloadCreator<
      Returned,
      ThunkArg,
      ThunkApiConfig
    >,
    options?: AsyncThunkOptions<ThunkArg, ThunkApiConfig>,
  ): AsyncThunk<Returned, ThunkArg, ThunkApiConfig> {
    type RejectedValue = GetRejectValue<ThunkApiConfig>
    type PendingMeta = GetPendingMeta<ThunkApiConfig>
    type FulfilledMeta = GetFulfilledMeta<ThunkApiConfig>
    type RejectedMeta = GetRejectedMeta<ThunkApiConfig>

    const fulfilled: AsyncThunkFulfilledActionCreator<
      Returned,
      ThunkArg,
      ThunkApiConfig
    > = createAction(
      typePrefix + '/fulfilled',
      (
        payload: Returned,
        requestId: string,
        arg: ThunkArg,
        meta?: FulfilledMeta,
      ) => ({
        payload,
        meta: {
          ...((meta as any) || {}),
          arg,
          requestId,
          requestStatus: 'fulfilled' as const,
        },
      }),
    )

    const pending: AsyncThunkPendingActionCreator<ThunkArg, ThunkApiConfig> =
      createAction(
        typePrefix + '/pending',
        (requestId: string, arg: ThunkArg, meta?: PendingMeta) => ({
          payload: undefined,
          meta: {
            ...((meta as any) || {}),
            arg,
            requestId,
            requestStatus: 'pending' as const,
          },
        }),
      )

    const rejected: AsyncThunkRejectedActionCreator<ThunkArg, ThunkApiConfig> =
      createAction(
        typePrefix + '/rejected',
        (
          error: Error | null,
          requestId: string,
          arg: ThunkArg,
          payload?: RejectedValue,
          meta?: RejectedMeta,
        ) => ({
          payload,
          error: ((options && options.serializeError) || miniSerializeError)(
            error || 'Rejected',
          ) as GetSerializedErrorType<ThunkApiConfig>,
          meta: {
            ...((meta as any) || {}),
            arg,
            requestId,
            rejectedWithValue: payload !== undefined,
            requestStatus: 'rejected' as const,
            aborted: error?.name === 'AbortError',
            condition: error?.name === 'ConditionError',
          },
        }),
      )

    // Per-store registry. The thunk middleware hands the same `getState`
    // function to every thunk of one store, so it is a stable key. Entries are
    // deleted as soon as their request settles, which keeps repeated dispatches
    // from accumulating in-flight records or timers.
    const registries = new WeakMap<() => unknown, ThunkRegistry>()

    function actionCreator(
      arg: ThunkArg,
      { signal }: AsyncThunkDispatchConfig = {},
    ): AsyncThunkAction<Returned, ThunkArg, Required<ThunkApiConfig>> {
      return (dispatch, getState, extra) => {
        const requestId = options?.idGenerator
          ? options.idGenerator(arg)
          : nanoid()

        const sharedKey = options?.requestKey?.(arg)
        // Construct the controller first, so a missing global `AbortController`
        // throws the same synchronous ReferenceError as before any registry
        // bookkeeping runs. An existing shared request already owns one.
        const newAbortController = new AbortController()

        // Every dispatch gets its own generation. A shared request is only
        // committed while it still owns the current generation for its key, so
        // an older request resolving after a newer dispatch cannot overwrite it.
        const registry = getOrInsertComputed(registries, getState, () => ({
          generation: 0,
          ownerGeneration: new Map<string, number>(),
          inflight: new Map<string, InflightRequest>(),
        }))
        const generation = ++registry.generation

        const existing =
          sharedKey === undefined ? undefined : registry.inflight.get(sharedKey)

        function makeAbortError(reason: string | undefined, timedOut: boolean) {
          return timedOut
            ? // eslint-disable-next-line no-throw-literal
              {
                name: 'TimeoutError',
                message: reason || timeoutAbortMessage,
              }
            : // eslint-disable-next-line no-throw-literal
              {
                name: 'AbortError',
                message: reason || 'Aborted',
              }
        }

        // A private request (no `requestKey`, or nothing in flight for it) gets
        // its own controller and is never tracked in the shared registry.
        let request: InflightRequest
        if (existing) {
          request = existing
        } else {
          let timeoutId: ReturnType<typeof setTimeout> | undefined
          let resolveSettled!: (action: object) => void
          const entry: InflightRequest = {
            ownerGeneration: generation,
            abortController: newAbortController,
            abortReason: undefined,
            timedOut: false,
            settled: undefined as unknown as Promise<object>,
            resolveSettled: undefined as unknown as (action: object) => void,
            abort(reason) {
              if (!newAbortController.signal.aborted) {
                entry.abortReason = reason
              }
              newAbortController.abort()
            },
            clearTimeout() {
              if (timeoutId !== undefined) {
                clearTimeout(timeoutId)
                timeoutId = undefined
              }
            },
          }

          if (options?.timeout !== undefined && options.timeout >= 0) {
            timeoutId = setTimeout(() => {
              entry.timedOut = true
              entry.abortReason = timeoutAbortMessage
              newAbortController.abort()
            }, options.timeout)
          }

          entry.settled = new Promise<object>((resolve) => {
            resolveSettled = resolve
          })
          entry.resolveSettled = (action: object) => {
            entry.clearTimeout()
            resolveSettled(action)
          }
          request = entry

          if (sharedKey !== undefined) {
            // Only a freshly created request takes ownership; a follower joins
            // the existing owner without changing the key's generation.
            registry.ownerGeneration.set(sharedKey, generation)
            registry.inflight.set(sharedKey, entry)
          }
        }

        const { abortController } = request
        let abortHandler: (() => void) | undefined

        // Each waiter keeps its own `abort`, which forwards to the (possibly
        // shared) underlying controller. Aborting any waiter cancels the shared
        // request, and every waiter observes the same terminal outcome.
        const abort = (reason?: string) => request.abort(reason)

        let detachExternalSignal: (() => void) | undefined
        if (signal) {
          if (signal.aborted) {
            abort(externalAbortMessage)
          } else {
            const onExternalAbort = () => abort(externalAbortMessage)
            signal.addEventListener('abort', onExternalAbort, { once: true })
            detachExternalSignal = () =>
              signal.removeEventListener('abort', onExternalAbort)
          }
        }

        const promise = (async function () {
          let finalAction:
            | ReturnType<typeof fulfilled>
            | ReturnType<typeof rejected>
          try {
            if (existing) {
              // A follower: the leader already ran the condition and payload
              // creator. Wait for its result and re-wrap it with this waiter's
              // own identity, without starting any duplicate work.
              const baseAction = (await existing.settled) as
                | ReturnType<typeof fulfilled>
                | ReturnType<typeof rejected>
              finalAction = withRequestIdentity(baseAction, requestId, arg)
            } else {
              let conditionResult = options?.condition?.(arg, {
                getState,
                extra,
              })
              if (isThenable(conditionResult)) {
                conditionResult = await conditionResult
              }

              if (conditionResult === false) {
                // eslint-disable-next-line no-throw-literal
                throw {
                  name: 'ConditionError',
                  message: 'Aborted due to condition callback returning false.',
                }
              }
              if (abortController.signal.aborted) {
                // The request was aborted (e.g. via an already-aborted external
                // signal, `abort()` during an async `condition`, or a timeout)
                // before the `pending` action was dispatched. Preserve the
                // abort/timeout reason instead of reporting a condition
                // rejection, so the `rejected` action is not silently swallowed.
                throw makeAbortError(request.abortReason, request.timedOut)
              }

              const abortedPromise = new Promise<never>((_, reject) => {
                abortHandler = () => {
                  reject(makeAbortError(request.abortReason, request.timedOut))
                }
                abortController.signal.addEventListener('abort', abortHandler, {
                  once: true,
                })
              })
              dispatch(
                pending(
                  requestId,
                  arg,
                  options?.getPendingMeta?.(
                    { requestId, arg },
                    { getState, extra },
                  ),
                ) as any,
              )
              finalAction = await Promise.race([
                abortedPromise,
                Promise.resolve(
                  payloadCreator(arg, {
                    dispatch,
                    getState,
                    extra,
                    requestId,
                    signal: abortController.signal,
                    abort,
                    rejectWithValue: ((
                      value: RejectedValue,
                      meta?: RejectedMeta,
                    ) => {
                      return new RejectWithValue(value, meta)
                    }) as any,
                    fulfillWithValue: ((
                      value: unknown,
                      meta?: FulfilledMeta,
                    ) => {
                      return new FulfillWithMeta(value, meta)
                    }) as any,
                  }),
                ).then((result) => {
                  if (result instanceof RejectWithValue) {
                    throw result
                  }
                  if (result instanceof FulfillWithMeta) {
                    return fulfilled(
                      result.payload,
                      requestId,
                      arg,
                      result.meta,
                    )
                  }
                  return fulfilled(result as any, requestId, arg)
                }),
              ])
            }
          } catch (err) {
            finalAction =
              err instanceof RejectWithValue
                ? rejected(null, requestId, arg, err.payload, err.meta)
                : rejected(err as any, requestId, arg)
          } finally {
            if (abortHandler) {
              abortController.signal.removeEventListener('abort', abortHandler)
            }
            detachExternalSignal?.()
          }

          // We dispatch the result action _after_ the catch, to avoid having any errors
          // here get swallowed by the try/catch block,
          // per https://twitter.com/dan_abramov/status/770914221638942720
          // and https://github.com/redux-toolkit/blob/e85eb17b39a2118d859f7b7746e0f3fee523e089/docs/tutorials/advanced-tutorial.md#async-error-handling-logic-in-thunks

          const skipDispatch =
            options &&
            !options.dispatchConditionRejection &&
            rejected.match(finalAction) &&
            (finalAction as any).meta.condition

          if (!skipDispatch) {
            dispatch(finalAction as any)
          }

          if (!existing) {
            // The generation guard runs inside the same async function as the
            // work (rather than in an extra `.then`), keeping the timing of the
            // returned promise identical to a non-shared thunk. A private
            // request always commits; a shared request only while its generation
            // still owns the key and it is still the registered in-flight
            // request. Either way `settled` resolves, so followers never hang.
            const ownsKey =
              sharedKey === undefined ||
              (registry.ownerGeneration.get(sharedKey) ===
                request.ownerGeneration &&
                registry.inflight.get(sharedKey) === request)
            if (ownsKey && sharedKey !== undefined) {
              registry.inflight.delete(sharedKey)
              registry.ownerGeneration.delete(sharedKey)
            }
            request.resolveSettled(finalAction)
          }

          return finalAction
        })()

        return Object.assign(promise as SafePromise<any>, {
          abort,
          requestId,
          arg,
          unwrap() {
            return promise.then<any>(unwrapResult)
          },
        })
      }
    }

    // Re-identifies a leader's terminal action for a follower so every waiter
    // resolves to an action carrying its own `requestId` and `arg`, while the
    // payload, error and every status flag stay shared and unchanged.
    function withRequestIdentity<T extends object>(
      action: T,
      requestId: string,
      arg: ThunkArg,
    ): T {
      return {
        ...action,
        meta: { ...(action as any).meta, requestId, arg },
      }
    }

    return Object.assign(
      actionCreator as AsyncThunkActionCreator<
        Returned,
        ThunkArg,
        ThunkApiConfig
      >,
      {
        pending,
        rejected,
        fulfilled,
        settled: isAnyOf(rejected, fulfilled),
        typePrefix,
      },
    )
  }
  createAsyncThunk.withTypes = () => createAsyncThunk

  return createAsyncThunk as CreateAsyncThunk<AsyncThunkConfig>
})()

interface UnwrappableAction {
  payload: any
  meta?: any
  error?: any
}

type UnwrappedActionPayload<T extends UnwrappableAction> = Exclude<
  T,
  { error: any }
>['payload']

/**
 * @public
 */
export function unwrapResult<R extends UnwrappableAction>(
  action: R,
): UnwrappedActionPayload<R> {
  if (action.meta && action.meta.rejectedWithValue) {
    throw action.payload
  }
  if (action.error) {
    throw action.error
  }
  return action.payload
}

type WithStrictNullChecks<True, False> = undefined extends boolean
  ? False
  : True

function isThenable(value: any): value is PromiseLike<any> {
  return (
    value !== null &&
    typeof value === 'object' &&
    typeof value.then === 'function'
  )
}
