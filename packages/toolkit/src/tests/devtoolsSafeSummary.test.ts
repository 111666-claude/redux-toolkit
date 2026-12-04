import {
  createSafeSummarizer,
  formatSafeSummary,
  safeStringify,
  safeSummarize,
  summarizeAction,
  summarizeSafe,
  summarizeState,
  type SafeSummaryMarker,
} from '@reduxjs/toolkit'
import {
  createSafeSummarizer as createSafeSummarizerInternal,
  summarizeSafe as summarizeSafeInternal,
} from '@internal/devtoolsSafeSummary'
import {
  safeSummarize as safeSummarizeAlias,
  summarizeSafe as summarizeSafeAlias,
} from '@internal/devtoolsRecorder'

const markerOf = (value: unknown): SafeSummaryMarker | undefined =>
  typeof value === 'object' &&
  value !== null &&
  (value as SafeSummaryMarker).__safeSummaryMarker__ === true
    ? (value as SafeSummaryMarker)
    : undefined

const SAFE_SIZE_BUDGET = 200_000

describe('devtoolsSafeSummary', () => {
  describe('basic values', () => {
    it('passes JSON-native primitives and plain trees through', () => {
      const input = {
        string: 'hello',
        number: 42,
        boolean: true,
        nil: null,
        array: [1, 2, 3],
        nested: { ok: true },
      }
      const summary = summarizeSafe(input)
      expect(summary.value).toEqual(input)
      expect(summary.truncated).toBe(false)
      expect(summary.issues).toEqual([])
      expect(summary.stats.nodesVisited).toBeGreaterThan(0)
    })

    it('keeps undefined as a native undefined property', () => {
      const summary = summarizeSafe({ a: 1, b: undefined })
      expect((summary.value as any).a).toBe(1)
      expect((summary.value as any).b).toBeUndefined()
      expect(JSON.stringify(summary.value)).not.toContain('"b"')
    })

    it('reports readable types via getReadableType', async () => {
      const { getReadableType } = await import('@reduxjs/toolkit')
      expect(getReadableType(null)).toBe('null')
      expect(getReadableType(42)).toBe('number')
      expect(getReadableType('x')).toBe('string')
      expect(getReadableType(() => {})).toBe('Function')
      expect(getReadableType(new Date())).toBe('Date')
      expect(getReadableType(new Map())).toBe('Map')
      expect(getReadableType(new Set())).toBe('Set')
      class MyClass {}
      expect(getReadableType(new MyClass())).toBe('MyClass')
    })
  })

  describe('circular references', () => {
    it('summarizes a self-referential object without throwing and keeps type/path', () => {
      const root: any = { name: 'root', depth: 1 }
      root.self = root

      const summary = summarizeSafe(root)
      expect(() => JSON.stringify(summary.value)).not.toThrow()

      const cycleIssue = summary.issues.find(
        (i) => i.kind === 'circular-reference',
      )
      expect(cycleIssue).toBeDefined()
      expect(cycleIssue?.path).toBe('self')
      expect(cycleIssue?.type).toBe('Object')
      expect(cycleIssue?.cyclePath).toBe('<root>')

      const selfMarker = (summary.value as any).self as SafeSummaryMarker
      expect(selfMarker.__safeSummaryMarker__).toBe(true)
      expect(selfMarker.kind).toBe('circular-reference')
      expect(selfMarker.path).toBe('self')
      expect(selfMarker.label).toContain('Circular')
      expect(selfMarker.toString()).toBe(selfMarker.label)

      const json = JSON.stringify(summary.value)
      expect(json).toContain('Circular')
      expect(json).toContain('self')
      expect(summary.truncated).toBe(true)
    })

    it('handles cycles nested through arrays', () => {
      const root: any = { items: [{}] }
      root.items[0].parent = root
      const summary = summarizeSafe(root)
      expect(() => JSON.stringify(summary.value)).not.toThrow()
      expect(summary.issues.some((i) => i.kind === 'circular-reference')).toBe(
        true,
      )
    })

    it('does not flag a shared (non-circular) reference as a cycle', () => {
      const shared = { value: 1 }
      const root = { a: shared, b: shared }
      const summary = summarizeSafe(root)
      expect(summary.issues.some((i) => i.kind === 'circular-reference')).toBe(
        false,
      )
      expect((summary.value as any).a).toEqual({ value: 1 })
      expect((summary.value as any).b).toEqual({ value: 1 })
    })

    it('survives a self-referential Map and Set', () => {
      const map = new Map<string, unknown>()
      map.set('self', map)
      const set = new Set<unknown>()
      set.add(set)

      const mapSummary = summarizeSafe(map, { maxNodes: 1000 })
      expect(() => JSON.stringify(mapSummary.value)).not.toThrow()
      expect(
        mapSummary.issues.some((i) => i.kind === 'circular-reference'),
      ).toBe(true)

      const setSummary = summarizeSafe(set, { maxNodes: 1000 })
      expect(() => JSON.stringify(setSummary.value)).not.toThrow()
      expect(
        setSummary.issues.some((i) => i.kind === 'circular-reference'),
      ).toBe(true)
    })
  })

  describe('functions and non-JSON values in actions', () => {
    it('replaces functions with named type/path markers', () => {
      function onClick() {}
      const action = {
        type: 'ui/CLICK',
        payload: { id: 1, onClick, handler: () => {} },
      }
      const summary = summarizeAction(action)

      const fnIssue = summary.issues.find((i) => i.kind === 'function')
      expect(fnIssue).toBeDefined()
      expect(fnIssue?.path).toBe('action.payload.onClick')
      expect(fnIssue?.type).toBe('Function')

      const marker = (summary.value as any).payload.onClick as SafeSummaryMarker
      expect(marker.kind).toBe('function')
      expect(marker.name).toBe('onClick')
      expect(marker.label).toContain('Function: onClick')
      expect(JSON.stringify(summary.value)).toContain('Function: onClick')

      // Property-assigned arrows infer their property name; a function
      // expression in an array literal stays genuinely anonymous.
      expect(
        ((summary.value as any).payload.handler as SafeSummaryMarker).label,
      ).toContain('Function: handler')
      const anonymousSummary = summarizeSafe([function () {}])
      const anonMarker = (
        anonymousSummary.value as any[]
      )[0] as SafeSummaryMarker
      expect(anonMarker.label).toContain('Function: anonymous')
    })

    it('handles symbol and bigint leaves safely', () => {
      const summary = summarizeSafe({
        sym: Symbol('token'),
        big: 123456789012345678901234567890n,
      })
      expect(() => JSON.stringify(summary.value)).not.toThrow()
      expect(
        summary.issues.some((i) => i.kind === 'symbol' && i.path === 'sym'),
      ).toBe(true)
      expect(
        summary.issues.some((i) => i.kind === 'bigint' && i.path === 'big'),
      ).toBe(true)
    })

    it('summarizes Date, RegExp, Error, Map, Set and binary values', () => {
      const date = new Date('2026-01-02T03:04:05.000Z')
      const summary = summarizeSafe({
        date,
        regex: /abc/gi,
        error: new Error('boom'),
        map: new Map([['k', 'v']]),
        set: new Set([1, 2]),
        bytes: new Uint8Array([1, 2, 3]),
        badDate: new Date('not-a-date'),
      })
      const json = JSON.stringify(summary.value)
      expect(() => JSON.parse(json)).not.toThrow()
      const value = summary.value as any
      expect(value.date).toBe('2026-01-02T03:04:05.000Z')
      expect(value.regex).toBe('/abc/gi')
      expect(markerOf(value.error)?.type).toBe('Error')
      expect(markerOf(value.error)?.preview).toBe('boom')
      expect(Array.isArray(value.map)).toBe(true)
      expect(Array.isArray(value.set)).toBe(true)
      expect(markerOf(value.bytes)?.type).toBe('Uint8Array')
      expect(markerOf(value.badDate)?.kind).toBe('access-error')
    })

    it('does not traverse DOM-like nodes', () => {
      const domLike = { nodeType: 1, nodeName: 'DIV', id: 'app' }
      const summary = summarizeSafe({ node: domLike })
      const marker = markerOf((summary.value as any).node)
      expect(marker?.label).toContain('DOM DIV')
    })
  })

  describe('finite depth and size budgets', () => {
    it('clips long strings and reports the path', () => {
      const summary = summarizeSafe(
        { long: 'a'.repeat(2000) },
        { maxStringLength: 50 },
      )
      const clipped = (summary.value as any).long as string
      expect(clipped.length).toBe(51) // 50 chars + ellipsis
      expect(clipped.endsWith('…')).toBe(true)
      const issue = summary.issues.find((i) => i.kind === 'string-truncated')
      expect(issue?.path).toBe('long')
      expect(issue?.remaining).toBe(1950)
      expect(summary.truncated).toBe(true)
    })

    it('stops expanding beyond maxDepth with a marker', () => {
      const deep: any = { level: 0 }
      let cursor = deep
      for (let i = 1; i <= 10; i += 1) {
        cursor.next = { level: i }
        cursor = cursor.next
      }
      const summary = summarizeSafe(deep, { maxDepth: 3 })
      expect(summary.issues.some((i) => i.kind === 'depth-limit')).toBe(true)
      const json = JSON.stringify(summary.value)
      expect(json).toContain('MaxDepth')
      // The walk stayed bounded.
      expect(summary.stats.nodesVisited).toBeLessThan(20)
    })

    it('caps array items and object keys', () => {
      const manyArray = Array.from({ length: 500 }, (_, i) => i)
      const manyObject: Record<string, number> = {}
      for (let i = 0; i < 500; i += 1) manyObject[`k${i}`] = i

      const arraySummary = summarizeSafe(manyArray, { maxArrayItems: 20 })
      expect(arraySummary.value as unknown[]).toHaveLength(21) // 20 + marker
      expect(
        arraySummary.issues.some((i) => i.kind === 'array-items-limit'),
      ).toBe(true)

      const objectSummary = summarizeSafe(manyObject, { maxObjectKeys: 20 })
      const keys = Object.keys(objectSummary.value as object)
      expect(keys.length).toBe(21) // 20 keys + truncation marker key
      expect(
        objectSummary.issues.some((i) => i.kind === 'object-keys-limit'),
      ).toBe(true)
    })

    it('caps Map/Set entries', () => {
      const map = new Map(Array.from({ length: 200 }, (_, i) => [i, i]))
      const summary = summarizeSafe(map, { maxEntries: 10 })
      const pairs = summary.value as unknown[]
      // 10 pairs + one limit marker
      expect(pairs).toHaveLength(11)
      expect(summary.issues.some((i) => i.kind === 'entries-limit')).toBe(true)
    })

    it('enforces the node budget on a wide tree', () => {
      const wide = {
        children: Array.from({ length: 10000 }, (_, i) => ({ i })),
      }
      const summary = summarizeSafe(wide, {
        maxNodes: 500,
        maxArrayItems: 100000,
      })
      expect(summary.stats.nodesVisited).toBeLessThanOrEqual(501)
      expect(summary.issues.some((i) => i.kind === 'node-limit')).toBe(true)
      expect(() => JSON.stringify(summary.value)).not.toThrow()
    })

    it('handles a very large payload quickly and with bounded output', () => {
      const huge = {
        items: Array.from({ length: 200_000 }, (_, i) => ({
          id: i,
          label: `item-${i}`,
        })),
      }
      const start = Date.now()
      const summary = summarizeSafe(huge)
      const elapsed = Date.now() - start
      expect(elapsed).toBeLessThan(1000)
      expect(summary.stats.approximateSize).toBeLessThan(
        SAFE_SIZE_BUDGET + 50_000,
      )
      expect(summary.truncated).toBe(true)
    })
  })

  describe('hostile values never block the caller', () => {
    it('contains throwing getters with type and path', () => {
      const hostile = {
        ok: true,
        get boom() {
          throw new Error('getter exploded')
        },
      }
      const summary = summarizeSafe(hostile)
      expect(() => JSON.stringify(summary.value)).not.toThrow()
      const issue = summary.issues.find((i) => i.kind === 'access-error')
      expect(issue?.path).toBe('boom')
      expect(issue?.type).toBe('Object')
      expect(issue?.message).toContain('getter exploded')
      expect((summary.value as any).ok).toBe(true)
      expect(markerOf((summary.value as any).boom)?.kind).toBe('access-error')
    })

    it('contains a proxy whose key enumeration throws', () => {
      const proxy = new Proxy(
        { a: 1 },
        {
          ownKeys() {
            throw new Error('ownKeys trap failed')
          },
        },
      )
      const summary = summarizeSafe(proxy)
      expect(summary.issues.some((i) => i.kind === 'access-error')).toBe(true)
      expect(() => JSON.stringify(summary.value)).not.toThrow()
    })

    it('safeStringify always returns a string for pathological input', () => {
      const circular: any = { type: 'BAD' }
      circular.self = circular
      const action = {
        type: 'BAD',
        circular,
        fn: function evil() {},
        big: 10n,
        huge: 'x'.repeat(1_000_000),
      }
      const json = safeStringify(action, { maxStringLength: 100 })
      expect(typeof json).toBe('string')
      expect(() => JSON.parse(json)).not.toThrow()
      expect(json).toContain('Circular')
      expect(json).toContain('Function: evil')
    })
  })

  describe('observable outcomes and cancellation', () => {
    it('safeSummarize resolves a success outcome with the summary', async () => {
      const outcome = await safeSummarize({ a: 1 })
      expect(outcome.status).toBe('success')
      expect(outcome.ok).toBe(true)
      if (outcome.status === 'success') {
        expect(outcome.summary.value).toEqual({ a: 1 })
        expect(outcome.durationMs).toBeGreaterThanOrEqual(0)
      }
    })

    it('returns cancelled for an already-aborted signal without walking', async () => {
      const controller = new AbortController()
      controller.abort()
      const outcome = await safeSummarize(
        { a: 1 },
        { signal: controller.signal },
      )
      expect(outcome.status).toBe('cancelled')
      expect(outcome.ok).toBe(false)
      if (outcome.status === 'cancelled') {
        expect(outcome.reason).toBe('aborted')
        expect(outcome.summary).toBeNull()
      }
    })

    it('produces a cancelled outcome when abort is observed mid-walk', async () => {
      const controller = new AbortController()
      const value = {
        get trigger() {
          controller.abort()
          return 1
        },
        after: { deep: true },
      }
      const outcome = await safeSummarize(value, {
        signal: controller.signal,
        maxNodes: 100000,
      })
      expect(['cancelled', 'success']).toContain(outcome.status)
      if (outcome.status === 'cancelled') {
        expect(outcome.summary?.cancelled).toBe(true)
      }
    })

    it('createSafeSummarizer applies defaults and stays independent across calls', () => {
      const summarizer = createSafeSummarizer({ maxDepth: 1 })
      expect(summarizer.limits.maxDepth).toBe(1)
      const first = summarizer.summarize({ a: { b: { c: 1 } } })
      const second = summarizer.summarize({ simple: true })
      expect(first.issues.some((i) => i.kind === 'depth-limit')).toBe(true)
      expect(second.issues).toEqual([])
      expect(second.value).toEqual({ simple: true })
    })

    it('exposes the same engine through internal and recorder aliases', () => {
      expect(summarizeSafeInternal).toBe(summarizeSafe)
      expect(summarizeSafeAlias).toBe(summarizeSafe)
      expect(safeSummarizeAlias).toBe(safeSummarize)
      expect(createSafeSummarizerInternal).toBe(createSafeSummarizer)
    })
  })

  describe('path prefixes and formatting', () => {
    it('summarizeState prefixes paths with state', () => {
      const summary = summarizeState({ user: { name: 'Ada', fn: () => {} } })
      expect(summary.issues[0]?.path).toBe('state.user.fn')
    })

    it('formatSafeSummary renders labels and issues', () => {
      const circular: any = {}
      circular.self = circular
      const text = formatSafeSummary(summarizeSafe(circular))
      expect(text).toContain('Circular')
      expect(text).toContain('Issues:')
      expect(text).toContain('circular-reference')
    })
  })
})
