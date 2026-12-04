/**
 * Bounded, failure-safe summarization for values that DevTools records.
 *
 * DevTools historically stringifies actions and state while building its
 * history. A single circular reference, an oversized payload, or a function
 * inside an action can make that stringification throw, which used to discard
 * the whole history entry (and, depending on the integration, the whole
 * history). The helpers in this module never let a value break recording:
 * they walk the value with explicit depth/size/node budgets and replace anything
 * they cannot faithfully carry with a readable marker that keeps the
 * *type* and *path* of the problematic node.
 *
 * The synchronous {@link summarizeSafe} entry point always returns a
 * {@link SafeSummary}; {@link safeSummarize} wraps it in an observable
 * success / failed / cancelled result for callers that want an explicit
 * outcome (and cooperative `AbortSignal` cancellation).
 *
 * @public
 */

/**
 * Default budgets for {@link SafeSummaryOptions}. The defaults are deliberately
 * conservative: enough to inspect a normal Redux action/state tree, small
 * enough that a pathological payload cannot turn recording into a memory or
 * CPU problem.
 */
export const SAFE_SUMMARY_DEFAULTS = {
  /** Maximum object/array nesting depth that is expanded. */
  maxDepth: 5,
  /** Maximum number of own string keys kept per plain object. */
  maxObjectKeys: 100,
  /** Maximum number of items kept per array. */
  maxArrayItems: 100,
  /** Maximum number of entries kept per `Map`/`Set`. */
  maxEntries: 100,
  /** Maximum length of an individual string (longer strings are clipped). */
  maxStringLength: 500,
  /** Maximum number of input nodes visited while walking one value. */
  maxNodes: 5000,
  /** Maximum number of issues collected per summary. */
  maxIssues: 100,
  /** Rough upper bound for the rendered summary size, in characters. */
  maxSize: 200_000,
} as const

/**
 * Classification of a node that was degraded while summarizing.
 *
 * @public
 */
export type SafeSummaryIssueKind =
  | 'circular-reference'
  | 'depth-limit'
  | 'size-limit'
  | 'node-limit'
  | 'string-truncated'
  | 'object-keys-limit'
  | 'array-items-limit'
  | 'entries-limit'
  | 'function'
  | 'symbol'
  | 'bigint'
  | 'non-finite-number'
  | 'unsupported-type'
  | 'access-error'
  | 'aborted'

/**
 * A single degraded/problematic node encountered while summarizing. Every issue
 * keeps the dot-notation `path` from the summary root and a human-readable
 * `type` name so the failure stays diagnosable without the raw value.
 *
 * @public
 */
export interface SafeSummaryIssue {
  /** Dot/bracket path of the node from the summary root (e.g. `payload.fn`). */
  path: string
  /** Why the node was not carried verbatim. */
  kind: SafeSummaryIssueKind
  /** Readable JS/constructor type of the node (e.g. `Function`, `Object`, `Promise`). */
  type: string
  /** Optional short, safe (size-bounded) message. */
  message?: string
  /** For circular references, the path where the same object was first seen. */
  cyclePath?: string
  /** Number of omitted siblings/entries when a cap was hit. */
  remaining?: number
}

/**
 * A JSON-safe placeholder for a node that could not be carried verbatim.
 *
 * Markers are plain data (so they survive `JSON.stringify` and DevTools
 * serialization) while their non-enumerable `toString()` renders the same
 * readable bracket label used in `label`.
 *
 * @public
 */
export interface SafeSummaryMarker {
  __safeSummaryMarker__: true
  kind: SafeSummaryIssueKind | 'type-placeholder'
  /** Readable bracket label, e.g. `[Circular → a]` or `[Function: onClick]`. */
  label: string
  /** Readable type name of the original node. */
  type: string
  /** Path of the node from the summary root. */
  path: string
  /** Original function/property/constructor name when known. */
  name?: string
  /** Short safe preview (e.g. an `Error` message or `Date` ISO string). */
  preview?: string
  /** For circular references, the first-seen path of the same object. */
  cyclePath?: string
  /** Number of omitted items when a cap was hit. */
  remaining?: number
}

/**
 * Statistics about a summary walk.
 *
 * @public
 */
export interface SafeSummaryStats {
  /** Number of input nodes visited. */
  nodesVisited: number
  /** Deepest depth reached (root is depth `0`). */
  maxDepthReached: number
  /** Approximate length of the JSON rendering of {@link SafeSummary.value}. */
  approximateSize: number
  /** Whether any depth/size/count cap was hit. */
  truncated: boolean
  /** Number of collected issues (may be capped). */
  issueCount: number
}

/**
 * The result of a synchronous, never-throwing safe summary.
 *
 * `value` is a JSON-safe tree: native JSON primitives stay themselves
 * (strings may be clipped), arrays/objects keep a bounded number of children,
 * and every degraded leaf is a {@link SafeSummaryMarker}.
 *
 * @public
 */
export interface SafeSummary {
  /** The bounded, JSON-safe summary tree. */
  value: unknown
  /** Whether any budget/cap was reached while walking. */
  truncated: boolean
  /** Whether the walk was stopped early by an aborted signal. */
  cancelled: boolean
  /** Readable diagnostics for every degraded node (capped). */
  issues: SafeSummaryIssue[]
  /** Walk statistics. */
  stats: SafeSummaryStats
}

/**
 * Options for {@link summarizeSafe} and {@link safeSummarize}. All limits are
 * optional and fall back to {@link SAFE_SUMMARY_DEFAULTS}.
 *
 * @public
 */
export interface SafeSummaryOptions {
  /** Maximum expanded nesting depth. @default 5 */
  maxDepth?: number
  /** Maximum own string keys per object. @default 100 */
  maxObjectKeys?: number
  /** Maximum items per array. @default 100 */
  maxArrayItems?: number
  /** Maximum entries per Map/Set. @default 100 */
  maxEntries?: number
  /** Maximum length of a single string. @default 500 */
  maxStringLength?: number
  /** Maximum visited nodes per summary. @default 5000 */
  maxNodes?: number
  /** Maximum collected issues. @default 100 */
  maxIssues?: number
  /** Rough rendered-size cap in characters. @default 200000 */
  maxSize?: number
  /**
   * Cooperative cancellation signal. The walk checks the signal at every
   * node/loop boundary; an already-aborted signal produces a `cancelled`
   * outcome immediately.
   */
  signal?: AbortSignal
  /** Prefix prepended to every reported path (e.g. `action` or `state`). */
  pathPrefix?: string
}

/**
 * The observable status of an asynchronous safe-summary run.
 *
 * @public
 */
export type SafeSummaryOutcomeStatus = 'success' | 'failed' | 'cancelled'

/**
 * Error information carried by a `failed` outcome. It is always a plain,
 * size-bounded object so reporting it cannot itself throw.
 *
 * @public
 */
export interface SafeSummaryErrorInfo {
  name: string
  message: string
}

/**
 * Observable three-way result of {@link safeSummarize} /
 * {@link createSafeSummarizer.summarizeAsync}.
 *
 * @public
 */
export type SafeSummaryOutcome =
  | {
      status: 'success'
      ok: true
      summary: SafeSummary
      durationMs: number
    }
  | {
      status: 'failed'
      ok: false
      error: SafeSummaryErrorInfo
      summary: SafeSummary | null
      durationMs: number
    }
  | {
      status: 'cancelled'
      ok: false
      reason: 'aborted'
      summary: SafeSummary | null
      durationMs: number
    }

/**
 * A reusable safe summarizer with fixed defaults/overrides. Instances hold
 * no per-value cache or background work, so creating and discarding them
 * repeatedly cannot accumulate state.
 *
 * @public
 */
export interface SafeSummarizer {
  /** The resolved limits used by this summarizer. */
  readonly limits: Required<Omit<SafeSummaryOptions, 'signal' | 'pathPrefix'>>
  /** Synchronously summarize `value`, merging `overrides` for this call. */
  summarize(value: unknown, overrides?: SafeSummaryOptions): SafeSummary
  /** Asynchronously summarize `value` and return the observable outcome. */
  summarizeAsync(
    value: unknown,
    overrides?: SafeSummaryOptions,
  ): Promise<SafeSummaryOutcome>
}

interface ResolvedLimits {
  maxDepth: number
  maxObjectKeys: number
  maxArrayItems: number
  maxEntries: number
  maxStringLength: number
  maxNodes: number
  maxIssues: number
  maxSize: number
}

interface WalkContext {
  limits: ResolvedLimits
  signal: AbortSignal | undefined
  pathPrefix: string
  issues: SafeSummaryIssue[]
  issueOverflow: number
  nodesVisited: number
  maxDepthReached: number
  size: number
  truncated: boolean
  cancelled: boolean
  /** Set when a hard budget (node count / rendered size) is exhausted. */
  halted: boolean
  haltKind: SafeSummaryIssueKind | undefined
  /** Objects on the current ancestor chain -> first path (cycle detection). */
  ancestors: Map<object, string>
}

const MARKER_TAG = '__safeSummaryMarker__' as const

function positiveLimit(value: number | undefined, fallback: number): number {
  if (value === undefined || value === null) return fallback
  const n = Math.floor(Number(value))
  if (!Number.isFinite(n) || n < 0) return fallback
  return n
}

function resolveLimits(options: SafeSummaryOptions): ResolvedLimits {
  return {
    maxDepth: positiveLimit(options.maxDepth, SAFE_SUMMARY_DEFAULTS.maxDepth),
    maxObjectKeys: positiveLimit(
      options.maxObjectKeys,
      SAFE_SUMMARY_DEFAULTS.maxObjectKeys,
    ),
    maxArrayItems: positiveLimit(
      options.maxArrayItems,
      SAFE_SUMMARY_DEFAULTS.maxArrayItems,
    ),
    maxEntries: positiveLimit(
      options.maxEntries,
      SAFE_SUMMARY_DEFAULTS.maxEntries,
    ),
    maxStringLength: positiveLimit(
      options.maxStringLength,
      SAFE_SUMMARY_DEFAULTS.maxStringLength,
    ),
    maxNodes: positiveLimit(options.maxNodes, SAFE_SUMMARY_DEFAULTS.maxNodes),
    maxIssues: positiveLimit(
      options.maxIssues,
      SAFE_SUMMARY_DEFAULTS.maxIssues,
    ),
    maxSize: positiveLimit(options.maxSize, SAFE_SUMMARY_DEFAULTS.maxSize),
  }
}

function joinPath(prefix: string, key: string): string {
  if (!prefix) return key
  return `${prefix}.${key}`
}

/**
 * Returns a readable type name for a value: constructor name when available,
 * otherwise the `Object.prototype.toString` tag, with primitive types mapped
 * to their `typeof` names.
 *
 * @public
 */
export function getReadableType(value: unknown): string {
  if (value === null) return 'null'
  const typeofValue = typeof value
  if (typeofValue !== 'object' && typeofValue !== 'function') {
    return typeofValue
  }
  const objectValue = value as object
  try {
    const constructorName = objectValue.constructor?.name
    if (typeof constructorName === 'string' && constructorName.length > 0) {
      return constructorName
    }
  } catch {
    // A hostile proxy can throw on `constructor`; fall through to toString tag.
  }
  try {
    const tag = Object.prototype.toString.call(objectValue).slice(8, -1)
    return tag || 'Object'
  } catch {
    return typeofValue === 'function' ? 'Function' : 'Object'
  }
}

function createMarker(
  init: Omit<SafeSummaryMarker, typeof MARKER_TAG>,
): SafeSummaryMarker {
  const marker: SafeSummaryMarker = {
    [MARKER_TAG]: true,
    ...init,
    path: init.path || '<root>',
  } as SafeSummaryMarker
  // Keep the marker's enumerable shape data-only (JSON-safe) while making
  // string/console rendering show the same readable label as the tree.
  Object.defineProperty(marker, 'toString', {
    value: () => init.label,
    enumerable: false,
    configurable: true,
    writable: true,
  })
  return marker
}

function addIssue(ctx: WalkContext, issue: SafeSummaryIssue): void {
  if (!issue.path) issue.path = '<root>'
  if (ctx.issues.length < ctx.limits.maxIssues) {
    ctx.issues.push(issue)
  } else {
    ctx.issueOverflow += 1
  }
}

function bumpSize(ctx: WalkContext, chars: number): void {
  ctx.size += Math.max(0, chars)
  if (ctx.size > ctx.limits.maxSize) {
    ctx.truncated = true
  }
}

function isAborted(ctx: WalkContext): boolean {
  if (ctx.cancelled) return true
  if (ctx.signal?.aborted) {
    ctx.cancelled = true
    return true
  }
  return false
}

function cancelledMarker(ctx: WalkContext, path: string): SafeSummaryMarker {
  return createMarker({
    kind: 'aborted',
    label: '[SummaryCancelled]',
    type: 'unknown',
    path,
  })
}

function limitMarker(
  ctx: WalkContext,
  kind: SafeSummaryIssueKind,
  path: string,
  type: string,
  label: string,
  message?: string,
  remaining?: number,
): SafeSummaryMarker {
  addIssue(ctx, { path, kind, type, message, remaining })
  ctx.truncated = true
  return createMarker({ kind, label, type, path, remaining })
}

/**
 * Synchronously produce a bounded, failure-safe summary of `value`.
 *
 * This function never throws for values found inside `value`: throwing
 * getters/proxy traps are contained at the offending node and reported as
 * `access-error` issues with the node's type and path. The returned summary
 * tree is JSON-safe by construction (cycles and non-JSON types become
 * markers), so callers can serialize it without the historical "one bad node
 * loses the whole history" failure.
 *
 * @param value The state, action, or any other recorded value.
 * @param options Depth/size/count budgets and optional cancellation signal.
 *
 * @public
 */
export function summarizeSafe(
  value: unknown,
  options: SafeSummaryOptions = {},
): SafeSummary {
  const ctx: WalkContext = {
    limits: resolveLimits(options),
    signal: options.signal,
    pathPrefix: options.pathPrefix ?? '',
    issues: [],
    issueOverflow: 0,
    nodesVisited: 0,
    maxDepthReached: 0,
    size: 0,
    truncated: false,
    cancelled: false,
    halted: false,
    haltKind: undefined,
    ancestors: new Map<object, string>(),
  }

  let rootValue: unknown
  try {
    rootValue = visit(value, ctx, ctx.pathPrefix, 0)
  } catch (error) {
    // Last-resort guard: the walker is supposed to contain every per-node
    // failure, but never let an unexpected walk error block the caller.
    const message = error instanceof Error ? error.message : String(error)
    addIssue(ctx, {
      path: ctx.pathPrefix || '<root>',
      kind: 'access-error',
      type: getReadableType(value),
      message,
    })
    rootValue = createMarker({
      kind: 'access-error',
      label: `[Unreadable ${getReadableType(value)}]`,
      type: getReadableType(value),
      path: ctx.pathPrefix || '<root>',
      preview: message.slice(0, ctx.limits.maxStringLength),
    })
    ctx.truncated = true
  }

  if (ctx.issueOverflow > 0) {
    addIssue(ctx, {
      path: ctx.pathPrefix || '<root>',
      kind: 'size-limit',
      type: 'Summary',
      message: `${ctx.issueOverflow} additional issue(s) were omitted due to the maxIssues limit`,
      remaining: ctx.issueOverflow,
    })
  }

  let approximateSize = ctx.size
  try {
    const rendered = JSON.stringify(rootValue)
    if (typeof rendered === 'string') approximateSize = rendered.length
  } catch {
    // The tree is built JSON-safe; if this still fails, keep the rough budget.
  }

  return {
    value: rootValue,
    truncated:
      ctx.truncated ||
      ctx.issues.some((i) =>
        [
          'depth-limit',
          'size-limit',
          'node-limit',
          'object-keys-limit',
          'array-items-limit',
          'entries-limit',
        ].includes(i.kind),
      ),
    cancelled: ctx.cancelled,
    issues: ctx.issues,
    stats: {
      nodesVisited: ctx.nodesVisited,
      maxDepthReached: ctx.maxDepthReached,
      approximateSize,
      truncated: ctx.truncated,
      issueCount: ctx.issues.length,
    },
  }
}

/** @internal Walk one node. Every branch is budget-bounded and throw-contained. */
function visit(
  value: unknown,
  ctx: WalkContext,
  path: string,
  depth: number,
): unknown {
  if (isAborted(ctx)) return cancelledMarker(ctx, path)

  // A hard budget was already exhausted by an earlier node; sibling loops
  // stop iterating, and later visits just place a lightweight marker.
  if (ctx.halted) {
    return createMarker({
      kind: ctx.haltKind ?? 'node-limit',
      label:
        ctx.haltKind === 'size-limit'
          ? '[SizeLimitExceeded]'
          : '[NodeBudgetExceeded]',
      type: getReadableType(value),
      path,
    })
  }

  ctx.nodesVisited += 1
  if (depth > ctx.maxDepthReached) ctx.maxDepthReached = depth

  if (ctx.nodesVisited > ctx.limits.maxNodes) {
    ctx.halted = true
    ctx.haltKind = 'node-limit'
    return limitMarker(
      ctx,
      'node-limit',
      path,
      getReadableType(value),
      '[NodeBudgetExceeded]',
      `Visited more than ${ctx.limits.maxNodes} nodes`,
    )
  }

  if (depth > ctx.limits.maxDepth) {
    return limitMarker(
      ctx,
      'depth-limit',
      path,
      getReadableType(value),
      `[MaxDepth: ${getReadableType(value)}]`,
      `Exceeded maxDepth ${ctx.limits.maxDepth}`,
    )
  }

  if (ctx.size > ctx.limits.maxSize) {
    ctx.halted = true
    ctx.haltKind = 'size-limit'
    return limitMarker(
      ctx,
      'size-limit',
      path,
      getReadableType(value),
      '[SizeLimitExceeded]',
      `Exceeded maxSize ${ctx.limits.maxSize} characters`,
    )
  }

  if (value === null) {
    bumpSize(ctx, 4)
    return null
  }

  const typeOf = typeof value

  if (typeOf === 'string') {
    return summarizeString(value as string, ctx, path)
  }

  if (typeOf === 'number') {
    const n = value as number
    if (!Number.isFinite(n)) {
      const label = `[Number: ${String(n)}]`
      addIssue(ctx, {
        path,
        kind: 'non-finite-number',
        type: 'Number',
        message: `Non-finite number ${String(n)} is not JSON-serializable`,
      })
      return createMarker({
        kind: 'non-finite-number',
        label,
        type: 'Number',
        path,
        preview: String(n),
      })
    }
    bumpSize(ctx, String(n).length)
    return n
  }

  if (typeOf === 'boolean') {
    bumpSize(ctx, value ? 4 : 5)
    return value
  }

  if (typeOf === 'undefined') {
    // Native JSON drops undefined properties; keeping the primitive lets both
    // JS consumers and JSON.stringify follow their normal semantics.
    return undefined
  }

  if (typeOf === 'bigint') {
    const text = clipString(String(value), ctx.limits.maxStringLength)
    addIssue(ctx, {
      path,
      kind: 'bigint',
      type: 'bigint',
      message: 'BigInt values are not JSON-serializable',
    })
    return createMarker({
      kind: 'bigint',
      label: `[BigInt: ${text}n]`,
      type: 'bigint',
      path,
      preview: `${text}n`,
    })
  }

  if (typeOf === 'symbol') {
    const description = (value as symbol).description
    const label = `[Symbol${description ? `: ${description}` : ''}]`
    addIssue(ctx, {
      path,
      kind: 'symbol',
      type: 'symbol',
      message: 'Symbol values are not JSON-serializable',
    })
    return createMarker({
      kind: 'symbol',
      label,
      type: 'symbol',
      path,
      name: description,
    })
  }

  if (typeOf === 'function') {
    const fn = value as (...args: any[]) => unknown
    const name = typeof fn.name === 'string' && fn.name ? fn.name : 'anonymous'
    addIssue(ctx, {
      path,
      kind: 'function',
      type: 'Function',
      message: 'Functions cannot be serialized; summarized by name',
    })
    return createMarker({
      kind: 'function',
      label: `[Function: ${name}]`,
      type: 'Function',
      path,
      name,
    })
  }

  // From here on value is a non-null object.
  return visitObject(value as object, ctx, path, depth)
}

function clipString(
  text: string,
  maxLength: number,
): {
  text: string
  clipped: boolean
  omitted: number
} {
  if (text.length <= maxLength) return { text, clipped: false, omitted: 0 }
  return {
    text: `${text.slice(0, maxLength)}…`,
    clipped: true,
    omitted: text.length - maxLength,
  }
}

function summarizeString(
  value: string,
  ctx: WalkContext,
  path: string,
): string {
  bumpSize(ctx, value.length)
  if (value.length <= ctx.limits.maxStringLength) return value

  const { text, omitted } = clipString(value, ctx.limits.maxStringLength)
  addIssue(ctx, {
    path,
    kind: 'string-truncated',
    type: 'string',
    message: `String clipped to ${ctx.limits.maxStringLength} characters`,
    remaining: omitted,
  })
  ctx.truncated = true
  bumpSize(ctx, text.length)
  return text
}

function visitObject(
  value: object,
  ctx: WalkContext,
  path: string,
  depth: number,
): unknown {
  // True cycle detection via the current ancestor chain (a shared reference
  // in two sibling branches is not a cycle and must not be flagged).
  const ancestorPath = ctx.ancestors.get(value)
  if (ancestorPath !== undefined) {
    const normalizedAncestorPath = ancestorPath || '<root>'
    addIssue(ctx, {
      path,
      kind: 'circular-reference',
      type: getReadableType(value),
      message: 'Circular reference detected; replaced with a marker',
      cyclePath: normalizedAncestorPath,
    })
    ctx.truncated = true
    return createMarker({
      kind: 'circular-reference',
      label: `[Circular → ${normalizedAncestorPath}]`,
      type: getReadableType(value),
      path,
      cyclePath: normalizedAncestorPath,
    })
  }

  // Register before dispatching to special containers (Map/Set iterate and
  // recurse, so a self-referential Map/Set must hit the ancestor check above).
  ctx.ancestors.set(value, path)
  try {
    // Bounded, readable handling for well-known non-JSON / special containers.
    const special = summarizeSpecialObject(value, ctx, path, depth)
    if (special !== undefined) return special

    if (Array.isArray(value)) {
      return visitArray(value as unknown[], ctx, path, depth)
    }
    return visitPlainObject(value, ctx, path, depth)
  } finally {
    ctx.ancestors.delete(value)
  }
}

/**
 * Handles built-in object types that should never be traversed generically
 * (DOM nodes, promises, weak collections, binary buffers, ...). Returns
 * `undefined` for ordinary objects that need generic key traversal.
 */
function summarizeSpecialObject(
  value: object,
  ctx: WalkContext,
  path: string,
  depth: number,
): unknown | undefined {
  const typeName = getReadableType(value)

  try {
    if (value instanceof Date) {
      const iso = value.toISOString()
      bumpSize(ctx, iso.length)
      return iso
    }
  } catch {
    return placeholderMarker(
      ctx,
      path,
      'Date',
      '[Invalid Date]',
      'Invalid Date',
    )
  }

  try {
    if (value instanceof RegExp) {
      const rendered = value.toString()
      const clipped = clipString(rendered, ctx.limits.maxStringLength)
      bumpSize(ctx, clipped.text.length)
      return clipped.text
    }
  } catch {
    return placeholderMarker(ctx, path, 'RegExp', '[Invalid RegExp]', 'RegExp')
  }

  if (value instanceof Map) {
    return visitMap(value as Map<unknown, unknown>, ctx, path, depth)
  }

  if (value instanceof Set) {
    return visitSet(value as Set<unknown>, ctx, path, depth)
  }

  if (value instanceof Error) {
    const message = clipString(
      value.message || value.name || 'Error',
      ctx.limits.maxStringLength,
    )
    addIssue(ctx, {
      path,
      kind: 'unsupported-type',
      type: value.name || 'Error',
      message: 'Error summarized by name and message',
    })
    return createMarker({
      kind: 'type-placeholder',
      label: `[${value.name || 'Error'}: ${message.text}]`,
      type: value.name || 'Error',
      path,
      name: value.name,
      preview: message.text,
    })
  }

  if (typeof Promise !== 'undefined' && value instanceof Promise) {
    addIssue(ctx, {
      path,
      kind: 'unsupported-type',
      type: 'Promise',
      message: 'Promise state cannot be inspected synchronously',
    })
    return createMarker({
      kind: 'type-placeholder',
      label: '[Promise]',
      type: 'Promise',
      path,
    })
  }

  if (value instanceof WeakMap || value instanceof WeakSet) {
    addIssue(ctx, {
      path,
      kind: 'unsupported-type',
      type: typeName,
      message: `${typeName} is not iterable and cannot be summarized`,
    })
    return createMarker({
      kind: 'type-placeholder',
      label: `[${typeName}]`,
      type: typeName,
      path,
    })
  }

  if (ArrayBuffer.isView(value)) {
    const viewLength = (value as { length?: unknown }).length
    const length = typeof viewLength === 'number' ? viewLength : undefined
    addIssue(ctx, {
      path,
      kind: 'unsupported-type',
      type: typeName,
      message: 'Binary view summarized by type and length',
      ...(length !== undefined ? { remaining: length } : {}),
    })
    return createMarker({
      kind: 'type-placeholder',
      label: `[${typeName}${length !== undefined ? ` length=${length}` : ''}]`,
      type: typeName,
      path,
      preview: length !== undefined ? `length=${length}` : undefined,
    })
  }

  if (value instanceof ArrayBuffer) {
    addIssue(ctx, {
      path,
      kind: 'unsupported-type',
      type: 'ArrayBuffer',
      message: 'Binary buffer summarized by byte length',
      remaining: value.byteLength,
    })
    return createMarker({
      kind: 'type-placeholder',
      label: `[ArrayBuffer bytes=${value.byteLength}]`,
      type: 'ArrayBuffer',
      path,
      preview: `bytes=${value.byteLength}`,
      remaining: value.byteLength,
    })
  }

  if (typeof URL !== 'undefined' && value instanceof URL) {
    try {
      const href = value.href
      bumpSize(ctx, href.length)
      return href
    } catch {
      return placeholderMarker(ctx, path, 'URL', '[URL]', 'URL')
    }
  }

  // Blob/File (browser) and DOM nodes carry enormous or cyclic internal
  // graphs; never traverse them.
  if (typeof Blob !== 'undefined' && value instanceof Blob) {
    const file = value as Blob & { name?: string; type?: string }
    return createMarker({
      kind: 'type-placeholder',
      label: `[${value.constructor?.name || 'Blob'} size=${value.size}${
        file.type ? ` type=${file.type}` : ''
      }]`,
      type: value.constructor?.name || 'Blob',
      path,
      preview: `size=${value.size}`,
    })
  }

  if (typeof (value as { nodeType?: unknown }).nodeType === 'number') {
    const node = value as {
      nodeName?: string
      tagName?: string
      id?: string
      className?: unknown
    }
    const name = node.nodeName || node.tagName || typeName
    return createMarker({
      kind: 'type-placeholder',
      label: `[DOM ${name}${node.id ? `#${node.id}` : ''}]`,
      type: typeName,
      path,
      name: String(name),
    })
  }

  return undefined
}

function placeholderMarker(
  ctx: WalkContext,
  path: string,
  type: string,
  label: string,
  message: string,
): SafeSummaryMarker {
  addIssue(ctx, { path, kind: 'access-error', type, message })
  return createMarker({ kind: 'access-error', label, type, path })
}

function visitArray(
  arr: unknown[],
  ctx: WalkContext,
  path: string,
  depth: number,
): unknown[] {
  const out: unknown[] = []
  const limit = ctx.limits.maxArrayItems

  for (let i = 0; i < arr.length; i += 1) {
    if (isAborted(ctx)) {
      out.push(cancelledMarker(ctx, joinPath(path, String(i))))
      break
    }
    if (ctx.halted) {
      out.push(
        createMarker({
          kind: ctx.haltKind ?? 'node-limit',
          label: `[Stopped at budget after ${i} items]`,
          type: 'Array',
          path,
          remaining: arr.length - i,
        }),
      )
      break
    }
    if (i >= limit) {
      const remaining = arr.length - limit
      addIssue(ctx, {
        path,
        kind: 'array-items-limit',
        type: 'Array',
        message: `Array has ${arr.length} items; only ${limit} were summarized`,
        remaining,
      })
      ctx.truncated = true
      out.push(
        createMarker({
          kind: 'array-items-limit',
          label: `[+${remaining} more array items]`,
          type: 'Array',
          path,
          remaining,
        }),
      )
      break
    }

    let item: unknown
    try {
      item = arr[i]
    } catch (error) {
      addIssue(ctx, {
        path: joinPath(path, String(i)),
        kind: 'access-error',
        type: 'Array',
        message: errorMessage(error),
      })
      out.push(
        createMarker({
          kind: 'access-error',
          label: '[Unreadable array item]',
          type: 'Array',
          path: joinPath(path, String(i)),
          preview: errorMessage(error).slice(0, ctx.limits.maxStringLength),
        }),
      )
      continue
    }

    out.push(visit(item, ctx, joinPath(path, String(i)), depth + 1))
    bumpSize(ctx, 2)
  }

  return out
}

interface ObjectKeyEntry {
  key: string | symbol
  display: string
}

function visitPlainObject(
  obj: object,
  ctx: WalkContext,
  path: string,
  depth: number,
): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  let keys: ObjectKeyEntry[]

  try {
    const stringKeys = Object.keys(obj)
    const symbolKeys =
      typeof Object.getOwnPropertySymbols === 'function'
        ? Object.getOwnPropertySymbols(obj)
        : []
    keys = [
      ...stringKeys.map((key) => ({ key, display: key })),
      ...symbolKeys.map((key) => ({
        key,
        display: `[Symbol(${key.description || ''})]`,
      })),
    ]
  } catch (error) {
    addIssue(ctx, {
      path,
      kind: 'access-error',
      type: getReadableType(obj),
      message: `Unable to enumerate keys: ${errorMessage(error)}`,
    })
    out.__safeSummaryError__ = createMarker({
      kind: 'access-error',
      label: `[Unreadable ${getReadableType(obj)}]`,
      type: getReadableType(obj),
      path,
      preview: errorMessage(error).slice(0, ctx.limits.maxStringLength),
    })
    ctx.truncated = true
    return out
  }

  const limit = ctx.limits.maxObjectKeys
  const totalKeys = keys.length
  const visibleKeys = keys.slice(0, limit)

  if (totalKeys > limit) {
    const remaining = totalKeys - limit
    addIssue(ctx, {
      path,
      kind: 'object-keys-limit',
      type: getReadableType(obj),
      message: `Object has ${totalKeys} keys; only ${limit} were summarized`,
      remaining,
    })
    ctx.truncated = true
  }

  for (const { key, display } of visibleKeys) {
    if (isAborted(ctx)) {
      out[display] = cancelledMarker(ctx, joinPath(path, display))
      break
    }
    if (ctx.halted) {
      break
    }

    const childPath = joinPath(path, display)
    let value: unknown
    try {
      value = (obj as Record<PropertyKey, unknown>)[key]
    } catch (error) {
      addIssue(ctx, {
        path: childPath,
        kind: 'access-error',
        type: getReadableType(obj),
        message: `Getter/property access threw: ${errorMessage(error)}`,
      })
      out[display] = createMarker({
        kind: 'access-error',
        label: '[Unreadable property]',
        type: getReadableType(obj),
        path: childPath,
        preview: errorMessage(error).slice(0, ctx.limits.maxStringLength),
      })
      continue
    }

    bumpSize(ctx, display.length + 2)
    out[display] = visit(value, ctx, childPath, depth + 1)
  }

  if (totalKeys > limit) {
    let truncationKey = '__safeSummaryTruncated__'
    let suffix = 1
    while (Object.prototype.hasOwnProperty.call(out, truncationKey)) {
      truncationKey = `__safeSummaryTruncated_${suffix++}__`
    }
    const remaining = totalKeys - limit
    out[truncationKey] = createMarker({
      kind: 'object-keys-limit',
      label: `[+${remaining} more object keys]`,
      type: getReadableType(obj),
      path,
      remaining,
    })
  }

  if (ctx.halted) {
    let haltKey = '__safeSummaryHalted__'
    let suffix = 1
    while (Object.prototype.hasOwnProperty.call(out, haltKey)) {
      haltKey = `__safeSummaryHalted_${suffix++}__`
    }
    out[haltKey] = createMarker({
      kind: ctx.haltKind ?? 'node-limit',
      label: '[Walk budget exhausted; remaining keys omitted]',
      type: getReadableType(obj),
      path,
    })
  }

  return out
}

function visitMap(
  map: Map<unknown, unknown>,
  ctx: WalkContext,
  path: string,
  depth: number,
): unknown[] {
  const out: unknown[] = []
  const limit = ctx.limits.maxEntries
  let index = 0

  try {
    for (const [key, value] of map.entries()) {
      if (isAborted(ctx)) {
        out.push(cancelledMarker(ctx, joinPath(path, String(index))))
        break
      }
      if (ctx.halted) {
        out.push(
          createMarker({
            kind: ctx.haltKind ?? 'node-limit',
            label: '[Map walk stopped at budget]',
            type: 'Map',
            path,
          }),
        )
        break
      }
      if (index >= limit) {
        addIssue(ctx, {
          path,
          kind: 'entries-limit',
          type: 'Map',
          message: `Map entries capped at ${limit}`,
          remaining: -1,
        })
        ctx.truncated = true
        out.push(
          createMarker({
            kind: 'entries-limit',
            label: `[Map: more than ${limit} entries]`,
            type: 'Map',
            path,
          }),
        )
        break
      }
      const entryPath = joinPath(path, String(index))
      out.push([
        visit(key, ctx, `${entryPath}.key`, depth + 1),
        visit(value, ctx, `${entryPath}.value`, depth + 1),
      ])
      index += 1
    }
  } catch (error) {
    addIssue(ctx, {
      path,
      kind: 'access-error',
      type: 'Map',
      message: `Map iteration threw: ${errorMessage(error)}`,
    })
    out.push(
      createMarker({
        kind: 'access-error',
        label: '[Unreadable Map]',
        type: 'Map',
        path,
        preview: errorMessage(error).slice(0, ctx.limits.maxStringLength),
      }),
    )
    ctx.truncated = true
  }

  return out
}

function visitSet(
  set: Set<unknown>,
  ctx: WalkContext,
  path: string,
  depth: number,
): unknown[] {
  const out: unknown[] = []
  const limit = ctx.limits.maxEntries
  let index = 0

  try {
    for (const item of set.values()) {
      if (isAborted(ctx)) {
        out.push(cancelledMarker(ctx, joinPath(path, String(index))))
        break
      }
      if (ctx.halted) {
        out.push(
          createMarker({
            kind: ctx.haltKind ?? 'node-limit',
            label: '[Set walk stopped at budget]',
            type: 'Set',
            path,
          }),
        )
        break
      }
      if (index >= limit) {
        addIssue(ctx, {
          path,
          kind: 'entries-limit',
          type: 'Set',
          message: `Set entries capped at ${limit}`,
        })
        ctx.truncated = true
        out.push(
          createMarker({
            kind: 'entries-limit',
            label: `[Set: more than ${limit} entries]`,
            type: 'Set',
            path,
          }),
        )
        break
      }
      out.push(visit(item, ctx, joinPath(path, String(index)), depth + 1))
      index += 1
    }
  } catch (error) {
    addIssue(ctx, {
      path,
      kind: 'access-error',
      type: 'Set',
      message: `Set iteration threw: ${errorMessage(error)}`,
    })
    out.push(
      createMarker({
        kind: 'access-error',
        label: '[Unreadable Set]',
        type: 'Set',
        path,
        preview: errorMessage(error).slice(0, ctx.limits.maxStringLength),
      }),
    )
    ctx.truncated = true
  }

  return out
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message || error.name
  try {
    return String(error)
  } catch {
    return 'Unknown error'
  }
}

function toErrorInfo(error: unknown): SafeSummaryErrorInfo {
  if (error instanceof Error) {
    return {
      name: error.name || 'Error',
      message: error.message || String(error),
    }
  }
  return { name: 'Error', message: errorMessage(error) }
}

/**
 * Asynchronously summarize `value` and return an observable
 * {@link SafeSummaryOutcome} discriminated by `status`
 * (`'success' | 'failed' | 'cancelled'`).
 *
 * The walk itself is synchronous and allocation-bounded (so the hot recording
 * path keeps its throughput); the returned promise gives callers a uniform
 * result channel and honors an `AbortSignal`. An already-aborted signal, or an
 * abort observed at a walk boundary, yields a `cancelled` outcome carrying the
 * partial summary when available.
 *
 * @public
 */
export async function safeSummarize(
  value: unknown,
  options: SafeSummaryOptions = {},
): Promise<SafeSummaryOutcome> {
  const startedAt = nowMs()

  if (options.signal?.aborted) {
    return {
      status: 'cancelled',
      ok: false,
      reason: 'aborted',
      summary: null,
      durationMs: nowMs() - startedAt,
    }
  }

  try {
    const summary = summarizeSafe(value, options)
    if (summary.cancelled) {
      return {
        status: 'cancelled',
        ok: false,
        reason: 'aborted',
        summary,
        durationMs: nowMs() - startedAt,
      }
    }
    return {
      status: 'success',
      ok: true,
      summary,
      durationMs: nowMs() - startedAt,
    }
  } catch (error) {
    return {
      status: 'failed',
      ok: false,
      error: toErrorInfo(error),
      summary: null,
      durationMs: nowMs() - startedAt,
    }
  }
}

/** Alias for {@link safeSummarize}, emphasizing the safe-result contract. */
export const summarizeSafely = safeSummarize

/** Alias for {@link safeSummarize}. */
export const safeSummarizeAsync = safeSummarize

/**
 * Synchronous alias for {@link summarizeSafe}.
 *
 * @public
 */
export const safeSummarizeSync = summarizeSafe

/**
 * Create a reusable summarizer with fixed options. The returned instance is
 * stateless between calls (no caches, listeners, or timers), so repeated use
 * and repeated creation/disposal cannot accumulate resources.
 *
 * @public
 */
export function createSafeSummarizer(
  options: SafeSummaryOptions = {},
): SafeSummarizer {
  const limits = resolveLimits(options)

  return {
    limits,
    summarize(value: unknown, overrides: SafeSummaryOptions = {}): SafeSummary {
      return summarizeSafe(value, { ...options, ...overrides })
    },
    async summarizeAsync(
      value: unknown,
      overrides: SafeSummaryOptions = {},
    ): Promise<SafeSummaryOutcome> {
      return safeSummarize(value, { ...options, ...overrides })
    },
  }
}

/**
 * Safe `JSON.stringify` replacement for recorded action/state payloads.
 *
 * Runs the bounded summarizer first and serializes its JSON-safe tree, so
 * circular references, functions, and oversized values can never make
 * stringification throw. The return value is always a string; in the unlikely
 * event serialization itself fails, a readable error envelope is returned.
 *
 * @param value The value to stringify.
 * @param options Summary budgets (and optional `indent` for pretty printing).
 *
 * @public
 */
export function safeStringify(
  value: unknown,
  options: SafeSummaryOptions & { indent?: number | string } = {},
): string {
  const { indent, ...summaryOptions } = options
  const summary = summarizeSafe(value, summaryOptions)
  try {
    return JSON.stringify(summary.value, null, indent ?? 0)
  } catch (error) {
    return JSON.stringify({
      __safeStringifyError__: true,
      type: getReadableType(value),
      message: errorMessage(error),
    })
  }
}

/**
 * Alias for {@link safeStringify}, emphasizing the safe serialization contract.
 *
 * @public
 */
export const safeSerialize = safeStringify

/**
 * Summarize an action with paths prefixed by `action` (e.g.
 * `action.payload.fn`).
 *
 * @public
 */
export function summarizeAction(
  action: unknown,
  options: SafeSummaryOptions = {},
): SafeSummary {
  return summarizeSafe(action, { ...options, pathPrefix: 'action' })
}

/**
 * Summarize state with paths prefixed by `state` (e.g. `state.user.profile`).
 *
 * @public
 */
export function summarizeState(
  state: unknown,
  options: SafeSummaryOptions = {},
): SafeSummary {
  return summarizeSafe(state, { ...options, pathPrefix: 'state' })
}

/**
 * Render a {@link SafeSummary} as a compact, human-readable text tree. Useful
 * for console diagnostics and tests that want to assert on readable labels.
 *
 * @public
 */
export function formatSafeSummary(summary: SafeSummary): string {
  const lines: string[] = []
  const render = (node: unknown, indent: string): void => {
    if (isMarker(node)) {
      lines.push(`${indent}${node.label}`)
      return
    }
    if (Array.isArray(node)) {
      node.forEach((item, index) => {
        if (isMarker(item)) {
          lines.push(`${indent}[${index}] ${item.label}`)
        } else if (isContainer(item)) {
          lines.push(`${indent}[${index}]`)
          render(item, `${indent}  `)
        } else {
          lines.push(`${indent}[${index}] ${formatPrimitive(item)}`)
        }
      })
      return
    }
    if (isPlainRecord(node)) {
      for (const [key, child] of Object.entries(node)) {
        if (isMarker(child)) {
          lines.push(`${indent}${key}: ${child.label}`)
        } else if (isContainer(child)) {
          lines.push(`${indent}${key}:`)
          render(child, `${indent}  `)
        } else {
          lines.push(`${indent}${key}: ${formatPrimitive(child)}`)
        }
      }
      return
    }
    lines.push(`${indent}${formatPrimitive(node)}`)
  }

  render(summary.value, '')
  if (summary.issues.length > 0) {
    lines.push('')
    lines.push('Issues:')
    for (const issue of summary.issues) {
      lines.push(
        `  - [${issue.kind}] ${issue.path || '<root>'} (${issue.type})${
          issue.message ? `: ${issue.message}` : ''
        }`,
      )
    }
  }
  return lines.join('\n')
}

function isMarker(node: unknown): node is SafeSummaryMarker {
  return (
    typeof node === 'object' &&
    node !== null &&
    (node as SafeSummaryMarker)[MARKER_TAG] === true
  )
}

function isContainer(
  node: unknown,
): node is Record<string, unknown> | unknown[] {
  return Array.isArray(node) || (typeof node === 'object' && node !== null)
}

function isPlainRecord(node: unknown): node is Record<string, unknown> {
  return typeof node === 'object' && node !== null && !Array.isArray(node)
}

function formatPrimitive(value: unknown): string {
  if (typeof value === 'string') return JSON.stringify(value.slice(0, 80))
  if (value === undefined) return 'undefined'
  return String(value)
}

function nowMs(): number {
  if (
    typeof performance !== 'undefined' &&
    typeof performance.now === 'function'
  ) {
    return performance.now()
  }
  return Date.now()
}
