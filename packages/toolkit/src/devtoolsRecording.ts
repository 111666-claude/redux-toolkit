/**
 * Lifecycle-managed, failure-safe DevTools recording layer.
 *
 * This module sits in front of the (browser-provided) Redux DevTools
 * extension or any test double of it and provides the guarantees the raw
 * serialization path lacks:
 *
 * - every action/state is passed through the bounded safe summarizer
 *   ({@link summarizeSafe}), so circular references, oversized payloads and
 *   functions can never discard a history entry or block a dispatch;
 * - time-travel / replay phases are explicitly read-only: while a replay is
 *   active (or a DevTools control/jump action is observed), `record` keeps
 *   appending nothing and reports a `skipped` outcome instead of re-recording
 *   the replayed actions;
 * - history-change notifications are coalesced **only inside an explicit
 *   transaction** ({@link createTransactionBatcher} /
 *   {@link DevToolsRecorder.runInTransaction}); notifications from separate
 *   transactions are delivered separately;
 * - every record produces an observable {@link DevToolsRecordResult} via the
 *   return value, the result listener channel and a bounded result log;
 * - {@link DevToolsRecorder.dispose} is idempotent, removes every listener and
 *   subscription, clears buffers and returns a confirmable
 *   {@link RecorderDisposeResult}. Recorders own no module-global state, so
 *   repeated creation/use/disposal cannot accumulate listeners, caches or
 *   background tasks.
 *
 * The recorder is opt-in: `configureStore`'s default DevTools wiring and the
 * real extension compose are untouched, preserving production behavior,
 * DevTools compatibility, Immer updates and the existing non-serializable
 * invariant exemptions.
 *
 * @public
 */

import type { Middleware, Store, StoreEnhancer } from 'redux'
import {
  safeStringify,
  summarizeSafe,
  type SafeSummary,
  type SafeSummaryIssue,
  type SafeSummaryOptions,
} from './devtoolsSafeSummary'

/**
 * Default maximum number of history entries kept by a recorder. Matches the
 * DevTools `maxAge` default of 50.
 *
 * @public
 */
export const DEVTOOLS_RECORDER_DEFAULT_MAX_AGE = 50

/**
 * Default size of the bounded outcome ring buffer.
 *
 * @public
 */
export const DEVTOOLS_RECORDER_DEFAULT_RESULT_LOG_SIZE = 100

/**
 * Patterns for DevTools control / time-travel actions that must never be
 * recorded as ordinary history. Covers both the modern `@@redux-devtools/`
 * prefix and the bare action types used by older instrument versions.
 *
 * @public
 */
export const DEVTOOLS_REPLAY_ACTION_PATTERNS: readonly (string | RegExp)[] = [
  /^@@redux-devtools\/(?:JUMP_TO_STATE|JUMP_TO_ACTION|ROLLBACK|COMMIT|RESET|SWEEP|IMPORT_STATE|PAUSE_RECORDING|LOCK_CHANGES|TOGGLE_ACTION|MONITOR_ACTION)$/,
  /^(?:JUMP_TO_STATE|JUMP_TO_ACTION|ROLLBACK|COMMIT|RESET|SWEEP|IMPORT_STATE|PAUSE_RECORDING|LOCK_CHANGES)$/,
  /^@@PAUSED$/,
]

/**
 * Plain action-type strings recognized as replay/control actions (the string
 * subset of {@link DEVTOOLS_REPLAY_ACTION_PATTERNS}, handy for config).
 *
 * @public
 */
export const DEVTOOLS_REPLAY_ACTION_TYPES: readonly string[] = [
  '@@redux-devtools/JUMP_TO_STATE',
  '@@redux-devtools/JUMP_TO_ACTION',
  '@@redux-devtools/ROLLBACK',
  '@@redux-devtools/COMMIT',
  '@@redux-devtools/RESET',
  '@@redux-devtools/SWEEP',
  '@@redux-devtools/IMPORT_STATE',
  '@@redux-devtools/PAUSE_RECORDING',
  '@@redux-devtools/LOCK_CHANGES',
  'JUMP_TO_STATE',
  'JUMP_TO_ACTION',
  'ROLLBACK',
  'COMMIT',
  'RESET',
  'SWEEP',
  'IMPORT_STATE',
  '@@PAUSED',
]

/**
 * Returns `true` when `action` looks like a DevTools replay/time-travel or
 * recording-control action. Additional exact strings/regexes can be supplied
 * via `extraPatterns` (e.g. a custom `pauseActionType`).
 *
 * @public
 */
export function isDevToolsReplayAction(
  action: unknown,
  extraPatterns: readonly (string | RegExp)[] = [],
): boolean {
  if (action === null || typeof action !== 'object') return false
  const type = (action as { type?: unknown }).type
  if (typeof type !== 'string') return false

  for (const pattern of DEVTOOLS_REPLAY_ACTION_PATTERNS) {
    if (pattern instanceof RegExp ? pattern.test(type) : type === pattern) {
      return true
    }
  }
  for (const pattern of extraPatterns) {
    if (pattern instanceof RegExp ? pattern.test(type) : type === pattern) {
      return true
    }
  }
  return false
}

/**
 * One safely summarized history entry. The action/state fields are
 * {@link SafeSummary} trees (JSON-safe bounded summaries), never the raw
 * potentially-circular payloads.
 *
 * @public
 */
export interface DevToolsHistoryEntry {
  /** Monotonic entry id (starts at 1). */
  id: number
  /** `action.type` when it is a string, otherwise a readable type label. */
  actionType: string
  /** Safe summary of the action. */
  action: SafeSummary
  /** Safe summary of the post-action state, or `null` when not recorded. */
  state: SafeSummary | null
  /** Epoch milliseconds (or the configured clock). */
  recordedAt: number
  /** Whether any node was degraded/truncated. */
  degraded: boolean
  /** Whether any size/depth/count cap was hit. */
  truncated: boolean
  /** Collected diagnostics from both summaries. */
  issues: SafeSummaryIssue[]
  /** Where the entry came from. */
  source: DevToolsEntrySource
}

/**
 * @public
 */
export type DevToolsEntrySource = 'dispatch' | 'manual' | 'import'

/**
 * The observable outcome of recording one action/state pair.
 *
 * `success` means an entry was appended (it may still be `degraded`).
 * `failed` means the record pipeline or a sink threw; the entry (if built) is
 * still retained in history when possible. `cancelled` means an abort signal
 * stopped the run before an entry was appended. `skipped` means the recorder
 * intentionally did not append — replay/read-only phase, disposal, or a
 * predicate/filter.
 *
 * @public
 */
export type DevToolsRecordResult =
  | DevToolsRecordSuccess
  | DevToolsRecordFailed
  | DevToolsRecordCancelled
  | DevToolsRecordSkipped

/**
 * @public
 */
export type DevToolsRecordStatus =
  | 'success'
  | 'failed'
  | 'cancelled'
  | 'skipped'

interface DevToolsRecordResultBase {
  /** Entry id when one was allocated, otherwise `null`. */
  id: number | null
  status: DevToolsRecordStatus
  /** Convenience boolean: `status === 'success'`. */
  ok: boolean
  /** Wall-clock duration of the record attempt in milliseconds. */
  durationMs: number
  /** Clock timestamp of the outcome. */
  at: number
}

/**
 * @public
 */
export interface DevToolsRecordSuccess extends DevToolsRecordResultBase {
  status: 'success'
  ok: true
  entry: DevToolsHistoryEntry
  /** True when the summaries contained degraded/truncated nodes. */
  degraded: boolean
}

/**
 * @public
 */
export interface DevToolsRecordFailed extends DevToolsRecordResultBase {
  status: 'failed'
  ok: false
  error: RecorderErrorInfo
  /** Pipeline phase that failed. */
  phase:
    | 'summarize-action'
    | 'summarize-state'
    | 'build-entry'
    | 'sink'
    | 'notify'
    | 'unknown'
  /** Entry built before the failure, if any (already retained when applicable). */
  entry?: DevToolsHistoryEntry
}

/**
 * @public
 */
export interface DevToolsRecordCancelled extends DevToolsRecordResultBase {
  status: 'cancelled'
  ok: false
  reason: 'aborted'
}

/**
 * @public
 */
export interface DevToolsRecordSkipped extends DevToolsRecordResultBase {
  status: 'skipped'
  ok: true
  skipped: true
  reason: 'replaying' | 'disposed' | 'filtered' | 'paused'
}

/**
 * Plain error info carried by failed outcomes.
 *
 * @public
 */
export interface RecorderErrorInfo {
  name: string
  message: string
}

/**
 * A sink that receives every successfully appended entry. Typical sinks are
 * test spies or an adapter over a DevTools-like connection. `send` throwing is
 * captured as a `failed` outcome without losing the retained history entry.
 *
 * @public
 */
export interface DevToolsRecordingSink {
  send?: (entry: DevToolsHistoryEntry) => void | unknown
  /**
   * Optional raw-safe hook receiving JSON strings produced by
   * {@link safeStringify} for the action and state.
   */
  sendJson?: (payload: {
    actionJson: string
    stateJson: string | null
    entry: DevToolsHistoryEntry
  }) => void | unknown
}

/**
 * Options for {@link createDevToolsRecorder} and
 * {@link createDevToolsRecordingEnhancer}.
 *
 * @public
 */
export interface DevToolsRecorderOptions {
  /** Maximum history entries retained (oldest evicted). @default 50 */
  maxAge?: number
  /** Bounded summary budgets forwarded to the safe summarizer. */
  summary?: SafeSummaryOptions
  /** Called synchronously with every record outcome. */
  onResult?: (result: DevToolsRecordResult) => void
  /** Number of recent outcomes kept in the result ring buffer. @default 100 */
  resultLogSize?: number
  /** Optional delivery sink for recorded entries. */
  sink?: DevToolsRecordingSink
  /**
   * Advanced filter. Return `false` to skip recording (outcome
   * `skipped`/`filtered`). Errors thrown by the predicate become failed
   * outcomes rather than propagating into dispatch.
   */
  predicate?: (state: unknown, action: unknown) => boolean
  /** Additional replay/control action matchers (strings or regexes). */
  replayActionTypes?: readonly (string | RegExp)[]
  /** Injectable clock for deterministic tests. @default Date.now */
  now?: () => number
}

/**
 * Confirmable result of disposing a recorder/batcher. The first call reports
 * what was released; later calls report `alreadyDisposed: true` with zeroed
 * counts. `released`/`ok`/`success` are boolean aliases of `disposed` for
 * callers with different assertion idioms.
 *
 * @public
 */
export interface RecorderDisposeResult {
  /** Always `true` once disposal has run (including repeat calls). */
  disposed: boolean
  /** `true` when this call was a no-op because dispose already ran. */
  alreadyDisposed: boolean
  /** Number of result/outcome listeners removed. */
  resultListenersRemoved: number
  /** Number of history/notification listeners removed. */
  historyListenersRemoved: number
  /** Number of external subscriptions (e.g. DevTools connection) removed. */
  subscriptionsRemoved: number
  /** Number of pending coalesced flushes cancelled. */
  pendingFlushesCancelled: number
  /** Number of buffered history entries released. */
  historyEntriesCleared: number
  /** Number of buffered outcomes released. */
  resultEntriesCleared: number
  /** Alias for `disposed`. */
  released: boolean
  /** Alias for `disposed`. */
  ok: boolean
  /** Alias for `disposed`. */
  success: boolean
}

/**
 * A transaction-scoped notification batcher.
 *
 * Notifications emitted while a transaction is open are coalesced into a
 * single notification when the outermost transaction commits. Notifications
 * emitted outside a transaction are delivered immediately. This is the
 * precise "only merge notifications within the same transaction" guarantee.
 *
 * @public
 */
export interface TransactionBatcher {
  /** Current nesting depth of open transactions. */
  readonly transactionDepth: number
  /** Subscribe to coalesced/immediate notifications. Returns an unsubscribe. */
  subscribe(listener: () => void): () => void
  /** Mark a notification dirty (coalesced inside a tx, immediate outside). */
  notify(): void
  /** Begin a transaction (nested transactions are supported). */
  beginTransaction(): number
  /** Commit the outermost open transaction and flush one coalesced notify. */
  commitTransaction(): void
  /** Roll back the outermost open transaction, discarding coalesced dirtiness. */
  rollbackTransaction(): void
  /** Run `fn` inside a transaction; commits on success, rolls back on throw. */
  runInTransaction<T>(fn: () => T): T
  /** Immediately deliver any coalesced dirty notification. */
  flush(): void
  /** Remove all listeners and reset state; returns a release report. */
  dispose(): BatcherDisposeResult
}

/**
 * @public
 */
export interface BatcherDisposeResult {
  disposed: boolean
  alreadyDisposed: boolean
  listenersRemoved: number
  pendingFlushesCancelled: number
}

/**
 * Creates a {@link TransactionBatcher}. The batcher is synchronous by design
 * (no timers or background tasks); a scheduled-flush variant can be built by
 * callers composing `notify` with their own scheduler.
 *
 * @public
 */
export function createTransactionBatcher(): TransactionBatcher {
  const listeners = new Set<() => void>()
  let depth = 0
  let dirty = false
  let disposed = false

  const emit = (): void => {
    if (disposed) return
    // Snapshot so unsubscribe/subscribe during a callback cannot corrupt iteration.
    for (const listener of Array.from(listeners)) {
      listener()
    }
  }

  const batcher: TransactionBatcher = {
    get transactionDepth() {
      return depth
    },
    subscribe(listener: () => void) {
      if (typeof listener !== 'function') {
        throw new TypeError('TransactionBatcher.subscribe expects a function')
      }
      listeners.add(listener)
      let active = true
      return () => {
        if (!active) return
        active = false
        listeners.delete(listener)
      }
    },
    notify() {
      if (disposed) return
      if (depth > 0) {
        dirty = true
        return
      }
      emit()
    },
    beginTransaction() {
      if (disposed)
        throw new Error('Cannot begin a transaction on a disposed batcher')
      depth += 1
      return depth
    },
    commitTransaction() {
      if (depth > 0) depth -= 1
      if (depth === 0 && dirty) {
        dirty = false
        emit()
      }
    },
    rollbackTransaction() {
      if (depth > 0) depth -= 1
      if (depth === 0) dirty = false
    },
    runInTransaction<T>(fn: () => T): T {
      batcher.beginTransaction()
      try {
        const result = fn()
        batcher.commitTransaction()
        return result
      } catch (error) {
        batcher.rollbackTransaction()
        throw error
      }
    },
    flush() {
      if (dirty) {
        dirty = false
        emit()
      }
    },
    dispose() {
      const alreadyDisposed = disposed
      const listenersRemoved = listeners.size
      const pendingFlushesCancelled = dirty ? 1 : 0
      listeners.clear()
      dirty = false
      depth = 0
      disposed = true
      return {
        disposed: true,
        alreadyDisposed,
        listenersRemoved,
        pendingFlushesCancelled,
      }
    },
  }

  return batcher
}

/**
 * Minimal shape of a Redux DevTools extension connection
 * (`window.__REDUX_DEVTOOLS_EXTENSION__()` return value) that the recorder can
 * forward safe entries to and subscribe to control messages from.
 *
 * @public
 */
export interface DevToolsConnection {
  send?: (action: unknown, state: unknown) => void | unknown
  subscribe?: (listener: (message: unknown) => void) => (() => void) | void
  init?: (state?: unknown) => void
}

/**
 * The recorder lifecycle handle returned by {@link createDevToolsRecorder}.
 *
 * @public
 */
export interface DevToolsRecorder {
  /** The resolved options (with defaults applied). */
  readonly options: Required<
    Omit<
      DevToolsRecorderOptions,
      | 'onResult'
      | 'sink'
      | 'predicate'
      | 'replayActionTypes'
      | 'now'
      | 'summary'
    >
  > & {
    summary: SafeSummaryOptions
    replayActionTypes: readonly (string | RegExp)[]
    now: () => number
  }
  /** Record an action and its post-action state. Never throws. */
  record(
    action: unknown,
    state?: unknown,
    options?: RecordOptions,
  ): DevToolsRecordResult
  /** Async variant of {@link DevToolsRecorder.record}. */
  recordAsync(
    action: unknown,
    state?: unknown,
    options?: RecordOptions,
  ): Promise<DevToolsRecordResult>
  /** Subscribe to every record outcome. Returns an idempotent unsubscribe. */
  onResult(listener: (result: DevToolsRecordResult) => void): () => void
  /** Alias for {@link onResult}. */
  subscribeResults(listener: (result: DevToolsRecordResult) => void): () => void
  /** Recent outcomes (bounded ring buffer), oldest first. */
  getResults(): readonly DevToolsRecordResult[]
  /** Current history entries (a snapshot copy), oldest first. */
  getHistory(): readonly DevToolsHistoryEntry[]
  /** Number of retained history entries. */
  readonly historyLength: number
  /** Drop all retained history; returns the number removed. */
  clearHistory(): number
  /** Subscribe to history-change notifications (transaction-coalesced). */
  subscribeHistory(listener: () => void): () => void
  /** Alias for {@link subscribeHistory}. */
  subscribe(listener: () => void): () => void
  /** Begin a read-only replay phase (nested; returns depth). */
  beginReplay(reason?: string): number
  /** End one replay phase (returns true when fully exited). */
  endReplay(): boolean
  /** Run `fn` inside a read-only replay phase, always ending it. */
  runReplay<T>(reason: string | undefined, fn: () => T): T
  /** Whether a replay phase is currently active. */
  isReplaying(): boolean
  /** Current replay state for diagnostics/tests. */
  getReplayState(): { active: boolean; depth: number; reason?: string }
  /** Coalesce history notifications within `fn` as one transaction. */
  runInTransaction<T>(fn: () => T): T
  /** Begin a notification transaction. */
  beginTransaction(): number
  /** Commit a notification transaction. */
  commitTransaction(): void
  /** Flush any coalesced history notification immediately. */
  flushNotifications(): void
  /**
   * Forward safe summaries to a DevTools-like connection and listen to its
   * control messages. Returns an unsubscribe function that also removes the
   * connection subscription.
   */
  attachConnection(connection: DevToolsConnection): () => void
  /** Handle a raw DevTools control message (drives replay detection). */
  handleConnectionMessage(message: unknown): void
  /** Whether dispose has run. */
  readonly disposed: boolean
  /** Release all resources; idempotent and confirmable via the result. */
  dispose(): RecorderDisposeResult
  /** Alias for {@link dispose}. */
  close(): RecorderDisposeResult
  /** `Symbol.dispose` support. */
  [Symbol.dispose](): RecorderDisposeResult
}

/**
 * Per-record options.
 *
 * @public
 */
export interface RecordOptions {
  /** Cancellation signal; an aborted signal yields a `cancelled` outcome. */
  signal?: AbortSignal
  /** Entry source tag. @default 'dispatch' */
  source?: DevToolsEntrySource
}

interface ResolvedRecorderOptions {
  maxAge: number
  resultLogSize: number
  summary: SafeSummaryOptions
  onResult?: (result: DevToolsRecordResult) => void
  sink?: DevToolsRecordingSink
  predicate?: (state: unknown, action: unknown) => boolean
  replayActionTypes: readonly (string | RegExp)[]
  now: () => number
}

/**
 * Creates a {@link DevToolsRecorder}. The recorder is fully self-contained:
 * all listeners, buffers and the batcher are instance state, and
 * {@link DevToolsRecorder.dispose} releases them deterministically.
 *
 * @public
 */
export function createDevToolsRecorder(
  options: DevToolsRecorderOptions = {},
): DevToolsRecorder {
  const resolved: ResolvedRecorderOptions = {
    maxAge:
      typeof options.maxAge === 'number' && options.maxAge > 0
        ? Math.floor(options.maxAge)
        : DEVTOOLS_RECORDER_DEFAULT_MAX_AGE,
    resultLogSize:
      typeof options.resultLogSize === 'number' && options.resultLogSize >= 0
        ? Math.floor(options.resultLogSize)
        : DEVTOOLS_RECORDER_DEFAULT_RESULT_LOG_SIZE,
    summary: options.summary ?? {},
    onResult: options.onResult,
    sink: options.sink,
    predicate: options.predicate,
    replayActionTypes: options.replayActionTypes ?? [],
    now: typeof options.now === 'function' ? options.now : () => Date.now(),
  }

  const history: DevToolsHistoryEntry[] = []
  const resultLog: DevToolsRecordResult[] = []
  const resultListeners = new Set<(result: DevToolsRecordResult) => void>()
  const batcher = createTransactionBatcher()

  let nextId = 0
  let replayDepth = 0
  let replayReason: string | undefined
  let disposed = false
  let connectionUnsubscribe: (() => void) | undefined
  let disposeReport: RecorderDisposeResult | undefined

  const now = (): number => resolved.now()

  const emitResult = (result: DevToolsRecordResult): void => {
    if (resolved.resultLogSize > 0) {
      resultLog.push(result)
      while (resultLog.length > resolved.resultLogSize) resultLog.shift()
    }
    if (resolved.onResult) {
      try {
        resolved.onResult(result)
      } catch {
        // A throwing global callback must not break recording; per-listener
        // errors from `onResult` subscribers are isolated below.
      }
    }
    for (const listener of Array.from(resultListeners)) {
      try {
        listener(result)
      } catch {
        // Isolate broken observers so one bad subscriber cannot affect recording.
      }
    }
  }

  const makeBase = (
    id: number | null,
    status: DevToolsRecordStatus,
    startedAt: number,
  ): DevToolsRecordResultBase => ({
    id,
    status,
    ok: status === 'success',
    durationMs: Math.max(0, now() - startedAt),
    at: now(),
  })

  const skipped = (
    reason: DevToolsRecordSkipped['reason'],
    startedAt: number,
    id: number | null = null,
  ): DevToolsRecordSkipped => ({
    ...makeBase(id, 'skipped', startedAt),
    status: 'skipped',
    ok: true,
    skipped: true,
    reason,
  })

  const recorder: DevToolsRecorder = {
    options: {
      maxAge: resolved.maxAge,
      resultLogSize: resolved.resultLogSize,
      summary: resolved.summary,
      replayActionTypes: resolved.replayActionTypes,
      now: resolved.now,
    },

    record(action: unknown, state?: unknown, recordOptions?: RecordOptions) {
      const startedAt = now()

      if (disposed) {
        const result = skipped('disposed', startedAt)
        emitResult(result)
        return result
      }

      if (recordOptions?.signal?.aborted) {
        const result: DevToolsRecordCancelled = {
          ...makeBase(null, 'cancelled', startedAt),
          status: 'cancelled',
          ok: false,
          reason: 'aborted',
        }
        emitResult(result)
        return result
      }

      // Read-only replay guard: explicit replay phase OR a DevTools control
      // action flowing through the recorder. Replayed actions are never
      // appended to history.
      if (
        replayDepth > 0 ||
        isDevToolsReplayAction(action, resolved.replayActionTypes)
      ) {
        const result = skipped('replaying', startedAt, nextId + 1)
        emitResult(result)
        return result
      }

      if (typeof resolved.predicate === 'function') {
        let allowed: boolean
        try {
          allowed = resolved.predicate(state, action)
        } catch (error) {
          const result: DevToolsRecordFailed = {
            ...makeBase(null, 'failed', startedAt),
            status: 'failed',
            ok: false,
            error: toErrorInfo(error),
            phase: 'unknown',
          }
          emitResult(result)
          return result
        }
        if (!allowed) {
          const result = skipped('filtered', startedAt)
          emitResult(result)
          return result
        }
      }

      let actionSummary: SafeSummary
      let stateSummary: SafeSummary | null = null

      try {
        actionSummary = summarizeSafe(action, {
          ...resolved.summary,
          pathPrefix: 'action',
          ...(recordOptions?.signal ? { signal: recordOptions.signal } : {}),
        })
      } catch (error) {
        const result: DevToolsRecordFailed = {
          ...makeBase(null, 'failed', startedAt),
          status: 'failed',
          ok: false,
          error: toErrorInfo(error),
          phase: 'summarize-action',
        }
        emitResult(result)
        return result
      }

      if (actionSummary.cancelled || recordOptions?.signal?.aborted) {
        const result: DevToolsRecordCancelled = {
          ...makeBase(nextId + 1, 'cancelled', startedAt),
          status: 'cancelled',
          ok: false,
          reason: 'aborted',
        }
        emitResult(result)
        return result
      }

      if (state !== undefined) {
        try {
          stateSummary = summarizeSafe(state, {
            ...resolved.summary,
            pathPrefix: 'state',
            ...(recordOptions?.signal ? { signal: recordOptions.signal } : {}),
          })
        } catch (error) {
          const result: DevToolsRecordFailed = {
            ...makeBase(nextId + 1, 'failed', startedAt),
            status: 'failed',
            ok: false,
            error: toErrorInfo(error),
            phase: 'summarize-state',
          }
          emitResult(result)
          return result
        }
        if (stateSummary.cancelled || recordOptions?.signal?.aborted) {
          const result: DevToolsRecordCancelled = {
            ...makeBase(nextId + 1, 'cancelled', startedAt),
            status: 'cancelled',
            ok: false,
            reason: 'aborted',
          }
          emitResult(result)
          return result
        }
      }

      const id = (nextId += 1)
      const issues = [...actionSummary.issues, ...(stateSummary?.issues ?? [])]
      const degraded = issues.length > 0
      const truncated =
        actionSummary.truncated || stateSummary?.truncated === true

      let entry: DevToolsHistoryEntry
      try {
        const actionType =
          action !== null &&
          typeof action === 'object' &&
          typeof (action as { type?: unknown }).type === 'string'
            ? ((action as { type: string }).type as string)
            : readableActionType(action)

        entry = {
          id,
          actionType,
          action: actionSummary,
          state: stateSummary,
          recordedAt: now(),
          degraded,
          truncated,
          issues,
          source: recordOptions?.source ?? 'dispatch',
        }
      } catch (error) {
        const result: DevToolsRecordFailed = {
          ...makeBase(id, 'failed', startedAt),
          status: 'failed',
          ok: false,
          error: toErrorInfo(error),
          phase: 'build-entry',
        }
        emitResult(result)
        return result
      }

      history.push(entry)
      while (history.length > resolved.maxAge) history.shift()

      // Coalesce history-change notifications through the transaction batcher.
      try {
        batcher.notify()
      } catch (error) {
        const result: DevToolsRecordFailed = {
          ...makeBase(id, 'failed', startedAt),
          status: 'failed',
          ok: false,
          error: toErrorInfo(error),
          phase: 'notify',
          entry,
        }
        emitResult(result)
        return result
      }

      // Deliver to the optional sink. A sink failure is observable but does
      // not roll back the retained history entry.
      if (resolved.sink) {
        try {
          resolved.sink.send?.(entry)
          if (resolved.sink.sendJson) {
            resolved.sink.sendJson({
              actionJson: safeStringify(action, {
                ...resolved.summary,
                pathPrefix: 'action',
              }),
              stateJson:
                state === undefined
                  ? null
                  : safeStringify(state, {
                      ...resolved.summary,
                      pathPrefix: 'state',
                    }),
              entry,
            })
          }
        } catch (error) {
          const result: DevToolsRecordFailed = {
            ...makeBase(id, 'failed', startedAt),
            status: 'failed',
            ok: false,
            error: toErrorInfo(error),
            phase: 'sink',
            entry,
          }
          emitResult(result)
          return result
        }
      }

      const success: DevToolsRecordSuccess = {
        ...makeBase(id, 'success', startedAt),
        status: 'success',
        ok: true,
        entry,
        degraded,
      }
      emitResult(success)
      return success
    },

    async recordAsync(
      action: unknown,
      state?: unknown,
      recordOptions?: RecordOptions,
    ) {
      // The synchronous pipeline is allocation-bounded and never blocks on I/O;
      // the microtask hop gives async callers a uniform promise result.
      return Promise.resolve(recorder.record(action, state, recordOptions))
    },

    onResult(listener) {
      if (typeof listener !== 'function') {
        throw new TypeError('onResult expects a function')
      }
      resultListeners.add(listener)
      let active = true
      return () => {
        if (!active) return
        active = false
        resultListeners.delete(listener)
      }
    },

    subscribeResults(listener) {
      return recorder.onResult(listener)
    },

    getResults() {
      return resultLog.slice()
    },

    getHistory() {
      return history.slice()
    },

    get historyLength() {
      return history.length
    },

    clearHistory() {
      const removed = history.length
      history.length = 0
      return removed
    },

    subscribeHistory(listener) {
      return batcher.subscribe(listener)
    },

    subscribe(listener) {
      return batcher.subscribe(listener)
    },

    beginReplay(reason?: string) {
      replayDepth += 1
      if (replayDepth === 1) replayReason = reason
      return replayDepth
    },

    endReplay() {
      if (replayDepth > 0) replayDepth -= 1
      if (replayDepth === 0) replayReason = undefined
      return replayDepth === 0
    },

    runReplay<T>(reason: string | undefined, fn: () => T): T {
      recorder.beginReplay(reason)
      try {
        return fn()
      } finally {
        recorder.endReplay()
      }
    },

    isReplaying() {
      return replayDepth > 0
    },

    getReplayState() {
      return {
        active: replayDepth > 0,
        depth: replayDepth,
        reason: replayReason,
      }
    },

    runInTransaction<T>(fn: () => T): T {
      return batcher.runInTransaction(fn)
    },

    beginTransaction() {
      return batcher.beginTransaction()
    },

    commitTransaction() {
      batcher.commitTransaction()
    },

    flushNotifications() {
      batcher.flush()
    },

    attachConnection(connection: DevToolsConnection) {
      if (!connection || typeof connection !== 'object') {
        throw new TypeError(
          'attachConnection expects a DevTools connection object',
        )
      }

      // Detach any previous connection first so repeated attachment cannot
      // accumulate result listeners or connection subscriptions.
      connectionUnsubscribe?.()

      // Forward safe, JSON-safe summaries through the extension connection's
      // `send(action, state)` wire shape via a result listener.
      const unsubscribeResults = recorder.onResult((result) => {
        if (result.status === 'success') {
          connection.send?.(
            result.entry.action.value,
            result.entry.state?.value ?? null,
          )
        }
      })

      let unsubscribeConnection: (() => void) | undefined
      if (typeof connection.subscribe === 'function') {
        const maybeUnsubscribe = connection.subscribe((message) => {
          recorder.handleConnectionMessage(message)
        })
        if (typeof maybeUnsubscribe === 'function') {
          unsubscribeConnection = maybeUnsubscribe
        }
      }

      const detach = () => {
        unsubscribeResults()
        unsubscribeConnection?.()
        if (connectionUnsubscribe === detach) {
          connectionUnsubscribe = undefined
        }
      }
      connectionUnsubscribe = detach
      return detach
    },

    handleConnectionMessage(message: unknown) {
      if (isDevToolsReplayAction(message, resolved.replayActionTypes)) {
        // A jump/rollback message announces a replay phase. The actual state
        // restoration is performed by the DevTools instrument; we only mark
        // the guard so any records produced around the message are suppressed.
        // The enhancer brackets the matching dispatched action; for message
        // driven flows the caller can also use runReplay explicitly.
        recorder.beginReplay(
          typeof message === 'object' && message !== null
            ? String((message as { type?: unknown }).type ?? 'devtools-message')
            : 'devtools-message',
        )
        // Release the guard on the next microtask after the instrument's
        // synchronous message handling/dispatch has completed.
        queueMicrotask(() => {
          recorder.endReplay()
        })
      }
    },

    get disposed() {
      return disposed
    },

    dispose() {
      if (disposeReport) {
        return { ...disposeReport, alreadyDisposed: true }
      }

      const connectionAttached = connectionUnsubscribe !== undefined
      const historyEntriesCleared = history.length
      const resultEntriesCleared = resultLog.length

      // Detach external connections first: their internal result listeners are
      // removed through the same unsubscribe path as ordinary subscribers.
      connectionUnsubscribe?.()
      connectionUnsubscribe = undefined

      const resultListenersRemoved = resultListeners.size
      resultListeners.clear()
      const batcherReport = batcher.dispose()
      const historyListenersRemoved = batcherReport.listenersRemoved
      history.length = 0
      resultLog.length = 0
      replayDepth = 0
      replayReason = undefined
      disposed = true

      const report: RecorderDisposeResult = {
        disposed: true,
        alreadyDisposed: false,
        resultListenersRemoved,
        historyListenersRemoved,
        subscriptionsRemoved: connectionAttached ? 1 : 0,
        pendingFlushesCancelled: batcherReport.pendingFlushesCancelled,
        historyEntriesCleared,
        resultEntriesCleared,
        released: true,
        ok: true,
        success: true,
      }
      disposeReport = report
      return report
    },

    close() {
      return recorder.dispose()
    },

    [Symbol.dispose]() {
      return recorder.dispose()
    },
  }

  return recorder
}

/** Count a batcher's subscribers is reported through its dispose result. */

function readableActionType(action: unknown): string {
  const typeName =
    action === null
      ? 'null'
      : typeof action === 'object'
        ? 'Object'
        : typeof action
  return `[untyped ${typeName}]`
}

function toErrorInfo(error: unknown): RecorderErrorInfo {
  if (error instanceof Error) {
    return {
      name: error.name || 'Error',
      message: error.message || String(error),
    }
  }
  let message: string
  try {
    message = String(error)
  } catch {
    message = 'Unknown error'
  }
  return { name: 'Error', message }
}

/**
 * Store enhancer that records every dispatched action (and the resulting
 * state) through a {@link DevToolsRecorder}, with replay-control actions
 * bracketed by the read-only guard.
 *
 * Recording failures are contained: the enhancer's dispatch always returns
 * the original dispatch result and never lets the recording layer block or
 * alter business dispatch semantics.
 *
 * When `options.recorder` is omitted the enhancer creates and owns a recorder
 * exposed as `store.devToolsRecorder`; dispose it via that handle to release
 * all resources. When a recorder is supplied, its lifecycle stays with the
 * caller.
 *
 * @public
 */
export interface DevToolsRecordingEnhancerOptions extends DevToolsRecorderOptions {
  /** Reuse an existing recorder instead of creating one. */
  recorder?: DevToolsRecorder
  /** Record post-dispatch state. @default true */
  includeState?: boolean
  /**
   * Bracket detected DevTools replay/control actions with the recorder's
   * read-only guard and skip recording them. @default true
   */
  guardReplayActions?: boolean
}

/**
 * A store augmented with the recording handle.
 *
 * @public
 */
export type DevToolsRecordingStore<S = unknown> = Store<S> & {
  devToolsRecorder: DevToolsRecorder
}

/**
 * Creates the safe DevTools recording store enhancer.
 *
 * @public
 */
export function createDevToolsRecordingEnhancer(
  options: DevToolsRecordingEnhancerOptions = {},
): StoreEnhancer {
  return ((
    createStore: (reducer: unknown, preloadedState?: unknown) => Store,
  ) =>
    (...args: [unknown, unknown?]) => {
      const store = createStore(...args)

      const ownsRecorder = options.recorder === undefined
      const recorder = options.recorder ?? createDevToolsRecorder(options)
      const includeState = options.includeState !== false
      const guardReplayActions = options.guardReplayActions !== false

      const recordingDispatch = (action: unknown): unknown => {
        const replayAction =
          guardReplayActions &&
          isDevToolsReplayAction(action, options.replayActionTypes)

        if (replayAction) {
          recorder.beginReplay(
            typeof action === 'object' && action !== null
              ? String((action as { type?: unknown }).type ?? 'devtools-action')
              : 'devtools-action',
          )
        }

        try {
          const result = (store.dispatch as (action: unknown) => unknown)(
            action,
          )

          if (!replayAction) {
            const state = includeState ? store.getState() : undefined
            // `record` never throws; the extra guard keeps the enhancer's
            // dispatch contract intact regardless of recorder internals.
            try {
              recorder.record(action, state, { source: 'dispatch' })
            } catch {
              // Defensive: recording must never affect the store dispatch.
            }
          }

          return result
        } finally {
          if (replayAction) recorder.endReplay()
        }
      }

      const enhancedStore = Object.assign({}, store, {
        dispatch: recordingDispatch,
        devToolsRecorder: recorder,
      }) as DevToolsRecordingStore

      // If the enhancer owns the recorder, expose it on the store so the
      // caller can confirm/release resources via `store.devToolsRecorder.dispose()`.
      if (ownsRecorder) {
        Object.defineProperty(enhancedStore, '__devToolsRecorderOwned__', {
          value: true,
          enumerable: false,
          configurable: true,
        })
      }

      return enhancedStore
    }) as StoreEnhancer
}

/**
 * Convenience factory alias matching the "safe DevTools enhancer" naming.
 *
 * @public
 */
export const createSafeDevToolsEnhancer = createDevToolsRecordingEnhancer

/**
 * Convenience factory alias.
 *
 * @public
 */
export const createSafeDevToolsRecorder = createDevToolsRecorder

/**
 * Convenience factory alias.
 *
 * @public
 */
export const createDevToolsRecording = createDevToolsRecorder

/**
 * Alias for {@link createTransactionBatcher}.
 *
 * @public
 */
export const createNotificationBatcher = createTransactionBatcher

/**
 * Alias for {@link isDevToolsReplayAction}.
 *
 * @public
 */
export const isReplayControlAction = isDevToolsReplayAction

/**
 * Options for {@link createDevToolsRecordingMiddleware}.
 *
 * @public
 */
export interface DevToolsRecordingMiddlewareOptions extends DevToolsRecorderOptions {
  /** Reuse an existing recorder instead of creating one. */
  recorder?: DevToolsRecorder
  /** Record the post-action state from `storeAPI.getState()`. @default true */
  includeState?: boolean
  /** Bracket detected replay/control actions with the read-only guard. @default true */
  guardReplayActions?: boolean
}

/**
 * Redux middleware counterpart of {@link createDevToolsRecordingEnhancer}.
 *
 * Runs the action through the rest of the middleware chain/reducer first,
 * then records the action and the resulting state through a
 * {@link DevToolsRecorder}. Replay/control actions are bracketed by the
 * recorder's read-only guard and not appended to history. Recording errors
 * are contained and can never change the middleware's return value.
 *
 * When `options.recorder` is omitted the middleware creates a recorder; keep a
 * reference via the option or dispose it through... the middleware does not
 * own a store lifecycle hook, so prefer passing a recorder you control and
 * call `dispose()` when the store is torn down.
 *
 * @public
 */
export function createDevToolsRecordingMiddleware(
  options: DevToolsRecordingMiddlewareOptions = {},
): Middleware {
  const recorder = options.recorder ?? createDevToolsRecorder(options)
  const includeState = options.includeState !== false
  const guardReplayActions = options.guardReplayActions !== false

  return (storeAPI) => (next) => (action: unknown) => {
    const replayAction =
      guardReplayActions &&
      isDevToolsReplayAction(action, options.replayActionTypes)

    if (replayAction) {
      recorder.beginReplay(
        typeof action === 'object' && action !== null
          ? String((action as { type?: unknown }).type ?? 'devtools-action')
          : 'devtools-action',
      )
    }

    try {
      const result = next(action as never)

      if (!replayAction) {
        const state = includeState ? storeAPI.getState() : undefined
        try {
          recorder.record(action, state, { source: 'dispatch' })
        } catch {
          // Recording must never affect the dispatched action's result.
        }
      }

      return result
    } finally {
      if (replayAction) recorder.endReplay()
    }
  }
}

/**
 * Alias for {@link createDevToolsRecordingMiddleware} emphasizing the safe
 * recording contract.
 *
 * @public
 */
export const createDevToolsSafeRecordingMiddleware =
  createDevToolsRecordingMiddleware

/**
 * Word-order alias for {@link createDevToolsRecorder}.
 *
 * @public
 */
export const createDevToolsSafeRecorder = createDevToolsRecorder
