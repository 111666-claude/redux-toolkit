import { createStore, applyMiddleware } from 'redux'
import {
  configureStore,
  createSlice,
  createDevToolsRecorder,
  createDevToolsRecordingEnhancer,
  createDevToolsRecordingMiddleware,
  createDevToolsSafeRecordingMiddleware,
  createTransactionBatcher,
  isDevToolsReplayAction,
  type DevToolsRecordResult,
  type DevToolsRecorder,
  type PayloadAction,
  type RecorderDisposeResult,
} from '@reduxjs/toolkit'
import * as SafeRecordingBarrel from '@internal/devtoolsSafeRecording'

const flushMicrotasks = () =>
  new Promise<void>((resolve) => queueMicrotask(() => resolve()))

function createMockConnection() {
  const send = vi.fn()
  const unsubscribe = vi.fn()
  let connectionListener: ((message: unknown) => void) | undefined
  const subscribe = vi.fn((listener: (message: unknown) => void) => {
    connectionListener = listener
    return unsubscribe
  })
  const connection = {
    send,
    subscribe,
    emit(message: unknown) {
      connectionListener?.(message)
    },
    unsubscribe,
  }
  return { connection, send, subscribe, unsubscribe, emit: connection.emit }
}

describe('createTransactionBatcher', () => {
  it('delivers notifications immediately outside a transaction', () => {
    const batcher = createTransactionBatcher()
    const listener = vi.fn()
    batcher.subscribe(listener)

    batcher.notify()
    batcher.notify()
    expect(listener).toHaveBeenCalledTimes(2)
  })

  it('coalesces all notifications inside one transaction into a single flush', () => {
    const batcher = createTransactionBatcher()
    const listener = vi.fn()
    batcher.subscribe(listener)

    batcher.runInTransaction(() => {
      batcher.notify()
      batcher.notify()
      batcher.notify()
      expect(listener).not.toHaveBeenCalled()
    })

    expect(listener).toHaveBeenCalledTimes(1)
  })

  it('merges nested transactions into one outer commit', () => {
    const batcher = createTransactionBatcher()
    const listener = vi.fn()
    batcher.subscribe(listener)

    batcher.beginTransaction()
    batcher.notify()
    batcher.beginTransaction()
    batcher.notify()
    batcher.commitTransaction() // inner commit: still open
    expect(listener).not.toHaveBeenCalled()
    batcher.commitTransaction() // outer commit: one flush
    expect(listener).toHaveBeenCalledTimes(1)
  })

  it('does not merge notifications across separate transactions', () => {
    const batcher = createTransactionBatcher()
    const listener = vi.fn()
    batcher.subscribe(listener)

    batcher.runInTransaction(() => {
      batcher.notify()
    })
    batcher.runInTransaction(() => {
      batcher.notify()
    })
    expect(listener).toHaveBeenCalledTimes(2)
  })

  it('rolls back coalesced dirtiness when the transaction throws', () => {
    const batcher = createTransactionBatcher()
    const listener = vi.fn()
    batcher.subscribe(listener)

    expect(() =>
      batcher.runInTransaction(() => {
        batcher.notify()
        throw new Error('tx failed')
      }),
    ).toThrow('tx failed')

    expect(listener).not.toHaveBeenCalled()
    batcher.notify()
    expect(listener).toHaveBeenCalledTimes(1)
  })

  it('unsubscribes and reports disposal counts', () => {
    const batcher = createTransactionBatcher()
    const listener = vi.fn()
    const unsubscribe = batcher.subscribe(listener)
    unsubscribe()
    batcher.notify()
    expect(listener).not.toHaveBeenCalled()

    const report = batcher.dispose()
    expect(report.disposed).toBe(true)
    expect(report.listenersRemoved).toBe(0)
    // A second dispose is safe.
    expect(batcher.dispose().alreadyDisposed).toBe(true)
  })
})

describe('DevToolsRecorder recording', () => {
  it('records a safe entry and exposes observable success results', () => {
    const onResult = vi.fn()
    const recorder = createDevToolsRecorder({ onResult })
    const outcomes: DevToolsRecordResult[] = []
    const unsubscribe = recorder.onResult((result) => outcomes.push(result))

    const action = { type: 'counter/increment', payload: { value: 1 } }
    const state = { counter: { value: 1 } }
    const result = recorder.record(action, state)

    expect(result.status).toBe('success')
    expect(result.ok).toBe(true)
    if (result.status === 'success') {
      expect(result.entry.id).toBe(1)
      expect(result.entry.actionType).toBe('counter/increment')
      expect(result.entry.action.value).toEqual(action)
      expect(result.entry.state?.value).toEqual(state)
      expect(result.entry.degraded).toBe(false)
    }

    expect(recorder.historyLength).toBe(1)
    expect(recorder.getHistory()[0]?.actionType).toBe('counter/increment')
    expect(onResult).toHaveBeenCalledTimes(1)
    expect(outcomes).toHaveLength(1)
    expect(recorder.getResults()).toHaveLength(1)

    // The result listener channel is unsubscribe-able.
    unsubscribe()
    recorder.record({ type: 'other' }, {})
    expect(outcomes).toHaveLength(1) // only the first was captured by this listener

    const report = recorder.dispose()
    expect(report.disposed).toBe(true)
    expect(report.released).toBe(true)
    expect(report.ok).toBe(true)
    expect(report.success).toBe(true)
    expect(report.alreadyDisposed).toBe(false)
    // The `outcomes` listener was unsubscribed before disposal; the `onResult`
    // option callback is caller-owned and not part of the listener set.
    expect(report.resultListenersRemoved).toBe(0)
    expect(report.historyEntriesCleared).toBe(2)
  })

  it('keeps the whole history when serialization would have failed', () => {
    const recorder = createDevToolsRecorder({ maxAge: 50 })
    const circular: any = { type: 'bad/circular' }
    circular.self = circular
    const badAction = {
      type: 'bad/everything',
      circular,
      fn: function risky() {},
      huge: 'x'.repeat(100_000),
    }

    for (let i = 0; i < 5; i += 1) {
      const result = recorder.record(
        { type: `ok/${i}`, index: i },
        { i },
        { source: 'dispatch' },
      )
      expect(result.status).toBe('success')
    }

    const badResult = recorder.record(badAction, { circular })
    expect(badResult.status).toBe('success')
    if (badResult.status === 'success') {
      expect(badResult.degraded).toBe(true)
      expect(badResult.entry.issues.length).toBeGreaterThan(0)
      // The entry is still fully JSON-serializable.
      expect(() => JSON.stringify(badResult.entry)).not.toThrow()
    }

    // Nothing was lost: 5 good entries + the degraded one.
    expect(recorder.historyLength).toBe(6)
    const types = recorder.getHistory().map((e) => e.actionType)
    expect(types).toContain('bad/everything')
    expect(types).toEqual([
      'ok/0',
      'ok/1',
      'ok/2',
      'ok/3',
      'ok/4',
      'bad/everything',
    ])

    recorder.dispose()
  })

  it('evicts oldest entries according to maxAge and keeps monotonic ids', () => {
    const recorder = createDevToolsRecorder({ maxAge: 3 })
    for (let i = 1; i <= 5; i += 1) {
      recorder.record({ type: `a${i}` })
    }
    const history = recorder.getHistory()
    expect(history.map((e) => e.id)).toEqual([3, 4, 5])
    expect(history.map((e) => e.actionType)).toEqual(['a3', 'a4', 'a5'])
    recorder.dispose()
  })

  it('returns cancelled for an aborted signal and appends nothing', async () => {
    const recorder = createDevToolsRecorder()
    const listener = vi.fn()
    recorder.onResult(listener)

    const controller = new AbortController()
    controller.abort()
    const syncResult = recorder.record(
      { type: 'x' },
      {},
      { signal: controller.signal },
    )
    expect(syncResult.status).toBe('cancelled')
    expect(recorder.historyLength).toBe(0)

    const asyncResult = await recorder.recordAsync(
      { type: 'y' },
      {},
      { signal: controller.signal },
    )
    expect(asyncResult.status).toBe('cancelled')
    expect(listener).toHaveBeenCalledTimes(2)
    recorder.dispose()
  })

  it('supports a bounded result log', () => {
    const recorder = createDevToolsRecorder({ resultLogSize: 3 })
    for (let i = 0; i < 5; i += 1) recorder.record({ type: `r${i}` })
    const results = recorder.getResults()
    expect(results).toHaveLength(3)
    expect(
      results.map((r) => (r.status === 'success' ? r.entry.actionType : null)),
    ).toEqual(['r2', 'r3', 'r4'])
    recorder.dispose()
  })

  it('filters actions through predicate and reports skipped/filtered', () => {
    const recorder = createDevToolsRecorder({
      predicate: (_state, action) =>
        (action as { type: string }).type !== 'hidden',
    })
    const allowed = recorder.record({ type: 'shown' }, {})
    const hidden = recorder.record({ type: 'hidden' }, {})
    expect(allowed.status).toBe('success')
    expect(hidden.status).toBe('skipped')
    if (hidden.status === 'skipped') expect(hidden.reason).toBe('filtered')
    expect(recorder.historyLength).toBe(1)

    // A throwing predicate becomes a failed outcome, never a throw.
    const broken = createDevToolsRecorder({
      predicate: () => {
        throw new Error('predicate boom')
      },
    })
    const result = broken.record({ type: 'x' })
    expect(result.status).toBe('failed')
    if (result.status === 'failed') {
      expect(result.error.message).toContain('predicate boom')
    }
    broken.dispose()
    recorder.dispose()
  })
})

describe('replay read-only guard', () => {
  it('does not append history while beginReplay is active', () => {
    const recorder = createDevToolsRecorder()
    expect(recorder.isReplaying()).toBe(false)

    const depth = recorder.beginReplay('test-time-travel')
    expect(depth).toBe(1)
    expect(recorder.isReplaying()).toBe(true)
    expect(recorder.getReplayState().reason).toBe('test-time-travel')

    const result = recorder.record({ type: 'replayed/action' }, {})
    expect(result.status).toBe('skipped')
    if (result.status === 'skipped') expect(result.reason).toBe('replaying')
    expect(recorder.historyLength).toBe(0)

    expect(recorder.endReplay()).toBe(true)
    expect(recorder.isReplaying()).toBe(false)

    const after = recorder.record({ type: 'normal/action' }, {})
    expect(after.status).toBe('success')
    expect(recorder.historyLength).toBe(1)
    recorder.dispose()
  })

  it('supports nested replay phases and runReplay cleanup on throw', () => {
    const recorder = createDevToolsRecorder()
    recorder.beginReplay()
    recorder.beginReplay()
    recorder.record({ type: 'a' })
    expect(recorder.endReplay()).toBe(false) // inner end: still active
    expect(recorder.isReplaying()).toBe(true)
    expect(recorder.endReplay()).toBe(true) // close the outer manual phase
    expect(recorder.isReplaying()).toBe(false)

    const thrown = new Error('replay failed')
    expect(() =>
      recorder.runReplay('outer', () => {
        recorder.record({ type: 'b' })
        throw thrown
      }),
    ).toThrow(thrown)

    expect(recorder.isReplaying()).toBe(false)
    expect(recorder.historyLength).toBe(0)
    recorder.record({ type: 'c' })
    expect(recorder.historyLength).toBe(1)
    recorder.dispose()
  })

  it('recognizes DevTools jump/control action types (prefixed and bare)', () => {
    expect(
      isDevToolsReplayAction({ type: '@@redux-devtools/JUMP_TO_STATE' }),
    ).toBe(true)
    expect(
      isDevToolsReplayAction({ type: '@@redux-devtools/JUMP_TO_ACTION' }),
    ).toBe(true)
    expect(isDevToolsReplayAction({ type: 'JUMP_TO_STATE' })).toBe(true)
    expect(isDevToolsReplayAction({ type: '@@PAUSED' })).toBe(true)
    expect(isDevToolsReplayAction({ type: 'counter/increment' })).toBe(false)
    expect(isDevToolsReplayAction(null)).toBe(false)
    expect(isDevToolsReplayAction({})).toBe(false)

    const recorder = createDevToolsRecorder({
      replayActionTypes: [/^custom\/replay$/],
    })
    expect(
      isDevToolsReplayAction({ type: 'custom/replay' }, [/^custom\/replay$/]),
    ).toBe(true)
    const jumpResult = recorder.record({ type: '@@redux-devtools/COMMIT' })
    expect(jumpResult.status).toBe('skipped')
    expect(recorder.historyLength).toBe(0)

    const customResult = recorder.record({ type: 'custom/replay' })
    expect(customResult.status).toBe('skipped')
    recorder.dispose()
  })

  it('marks connection jump messages as replay and releases on microtask', async () => {
    const recorder = createDevToolsRecorder()
    recorder.handleConnectionMessage({ type: 'JUMP_TO_STATE' })
    expect(recorder.isReplaying()).toBe(true)
    await flushMicrotasks()
    expect(recorder.isReplaying()).toBe(false)
    recorder.dispose()
  })
})

describe('transaction-scoped history notifications', () => {
  it('coalesces recorder history subscribers inside a transaction only', () => {
    const recorder = createDevToolsRecorder()
    const historyListener = vi.fn()
    recorder.subscribeHistory(historyListener)

    recorder.record({ type: 'a' }, {})
    recorder.record({ type: 'b' }, {})
    expect(historyListener).toHaveBeenCalledTimes(2)

    historyListener.mockClear()
    recorder.runInTransaction(() => {
      recorder.record({ type: 'c' }, {})
      recorder.record({ type: 'd' }, {})
      recorder.record({ type: 'e' }, {})
      expect(historyListener).not.toHaveBeenCalled()
    })
    expect(historyListener).toHaveBeenCalledTimes(1)

    // Explicit transaction API behaves the same.
    historyListener.mockClear()
    recorder.beginTransaction()
    recorder.record({ type: 'f' }, {})
    recorder.commitTransaction()
    expect(historyListener).toHaveBeenCalledTimes(1)

    recorder.dispose()
  })

  it('allows detaching history listeners', () => {
    const recorder = createDevToolsRecorder()
    const listener = vi.fn()
    const unsubscribe = recorder.subscribe(listener)
    recorder.record({ type: 'a' })
    expect(listener).toHaveBeenCalledTimes(1)
    unsubscribe()
    recorder.record({ type: 'b' })
    expect(listener).toHaveBeenCalledTimes(1)
    recorder.dispose()
  })
})

describe('sinks and DevTools connections', () => {
  it('delivers entries to a sink and reports sink failures without losing history', () => {
    const send = vi.fn()
    const recorder = createDevToolsRecorder({ sink: { send } })
    const result = recorder.record({ type: 'ok' }, { value: 1 })
    expect(result.status).toBe('success')
    expect(send).toHaveBeenCalledTimes(1)
    expect(send.mock.calls[0]?.[0].actionType).toBe('ok')

    const failingSink = vi.fn(() => {
      throw new Error('sink down')
    })
    const resilient = createDevToolsRecorder({ sink: { send: failingSink } })
    const failed = resilient.record({ type: 'should-still-keep' }, {})
    expect(failed.status).toBe('failed')
    if (failed.status === 'failed') {
      expect(failed.phase).toBe('sink')
      expect(failed.entry?.actionType).toBe('should-still-keep')
    }
    expect(resilient.historyLength).toBe(1)
    resilient.dispose()
    recorder.dispose()
  })

  it('attaches to a DevTools-like connection and forwards safe summaries', async () => {
    const recorder = createDevToolsRecorder()
    const mock = createMockConnection()
    const detach = recorder.attachConnection(mock.connection)

    recorder.record(
      {
        type: 'payload/action',
        payload: { fn: function run() {} },
      },
      { ok: true },
    )

    expect(mock.send).toHaveBeenCalledTimes(1)
    const [sentAction, sentState] = mock.send.mock.calls[0]
    // Forwarded data is the JSON-safe summary tree.
    expect(sentAction.__safeSummaryMarker__).toBeUndefined()
    expect(JSON.stringify(sentAction)).toContain('Function: run')
    expect(sentState).toEqual({ ok: true })
    expect(mock.subscribe).toHaveBeenCalledTimes(1)

    // Connection control messages drive the replay guard.
    mock.emit({ type: 'JUMP_TO_ACTION' })
    expect(recorder.isReplaying()).toBe(true)

    // Detaching removes the connection subscription and result listener.
    detach()
    expect(mock.unsubscribe).toHaveBeenCalledTimes(1)
    await flushMicrotasks()
    recorder.dispose()
  })

  it('re-attaching a connection does not accumulate subscriptions', () => {
    const recorder = createDevToolsRecorder()
    const first = createMockConnection()
    const second = createMockConnection()

    recorder.attachConnection(first.connection)
    recorder.attachConnection(second.connection)

    expect(first.unsubscribe).toHaveBeenCalledTimes(1) // previous detached
    recorder.record({ type: 'a' })
    expect(first.send).not.toHaveBeenCalled()
    expect(second.send).toHaveBeenCalledTimes(1)

    const report = recorder.dispose()
    expect(second.unsubscribe).toHaveBeenCalledTimes(1)
    expect(report.subscriptionsRemoved).toBe(1)
  })
})

describe('createDevToolsRecordingEnhancer', () => {
  it('records dispatch/state through a real Redux store and guards replay actions', () => {
    const recorder = createDevToolsRecorder()
    const enhancer = createDevToolsRecordingEnhancer({ recorder })
    const reducer = (
      state = { count: 0 },
      action: { type: string; amount?: number },
    ) => {
      switch (action.type) {
        case 'inc':
          return { count: state.count + (action.amount ?? 1) }
        default:
          return state
      }
    }
    const store = createStore(reducer, enhancer as any) as any

    const dispatchResult = store.dispatch({ type: 'inc', amount: 2 })
    expect(dispatchResult).toEqual({ type: 'inc', amount: 2 })
    expect(store.getState()).toEqual({ count: 2 })
    expect(recorder.historyLength).toBe(1)
    const entry = recorder.getHistory()[0]!
    expect(entry.actionType).toBe('inc')
    expect(entry.state?.value).toEqual({ count: 2 })

    // Time-travel control action is bracketed read-only and not recorded.
    store.dispatch({ type: '@@redux-devtools/JUMP_TO_STATE', payload: {} })
    expect(recorder.historyLength).toBe(1)
    expect(recorder.isReplaying()).toBe(false) // bracket exits after dispatch

    // Normal actions resume recording.
    store.dispatch({ type: 'inc' })
    expect(recorder.historyLength).toBe(2)
    expect(store.getState().count).toBe(3)

    const report = recorder.dispose()
    expect(report.disposed).toBe(true)
  })

  it('never lets recorder/sink failures affect dispatch', () => {
    const enhancer = createDevToolsRecordingEnhancer({
      sink: {
        send() {
          throw new Error('enhancer sink failure')
        },
      },
    })
    const store = createStore(
      (state = 0, action: { type: string }) =>
        action.type === 'inc' ? state + 1 : state,
      enhancer as any,
    ) as any

    expect(() => store.dispatch({ type: 'inc' })).not.toThrow()
    expect(store.getState()).toBe(1)
    const recorder = store.devToolsRecorder as DevToolsRecorder
    expect(recorder).toBeDefined()
    const last = recorder.getResults().at(-1)
    expect(last?.status).toBe('failed')
    recorder.dispose()
  })

  it('works end-to-end with configureStore, createSlice and Immer state', () => {
    interface Todo {
      id: number
      text: string
      done: boolean
    }
    const slice = createSlice({
      name: 'todos',
      initialState: {
        items: [{ id: 1, text: 'write tests', done: false }],
      } as { items: Todo[] },
      reducers: {
        addTodo: (
          state,
          action: PayloadAction<{ id: number; text: string }>,
        ) => {
          state.items.push({ ...action.payload, done: false })
        },
        toggle: (state, action: PayloadAction<number>) => {
          const todo = state.items.find((t) => t.id === action.payload)
          if (todo) todo.done = !todo.done
        },
      },
    })

    const recorder = createDevToolsRecorder()
    const store = configureStore({
      reducer: { todos: slice.reducer },
      enhancers: (getDefaultEnhancers) =>
        getDefaultEnhancers().concat(
          createDevToolsRecordingEnhancer({ recorder }),
        ),
    })

    store.dispatch(slice.actions.addTodo({ id: 2, text: 'ship it' }))
    store.dispatch(slice.actions.toggle(1))
    // A pathological action must not break the store or recording.
    const circular: any = { id: 'c' }
    circular.self = circular
    store.dispatch({
      type: 'weird/action',
      payload: { circular, fn: () => {} },
    })

    expect(store.getState().todos.items).toHaveLength(2)
    expect(store.getState().todos.items[0]?.done).toBe(true)
    expect(recorder.historyLength).toBe(3)

    const addEntry = recorder
      .getHistory()
      .find((e) => e.actionType === 'todos/addTodo')!
    expect(addEntry.state?.value).toMatchObject({
      todos: { items: [{ id: 1 }, { id: 2, text: 'ship it' }] },
    })

    const weird = recorder
      .getHistory()
      .find((e) => e.actionType === 'weird/action')!
    expect(weird.degraded).toBe(true)
    expect(() => JSON.stringify(weird)).not.toThrow()

    recorder.dispose()
  })
})

describe('lifecycle idempotence and no accumulation', () => {
  it('repeated create/use/dispose cycles release every listener and subscription', () => {
    for (let cycle = 0; cycle < 20; cycle += 1) {
      const mock = createMockConnection()
      const recorder = createDevToolsRecorder()
      const resultListener = vi.fn()
      const historyListener = vi.fn()
      recorder.onResult(resultListener)
      recorder.subscribeHistory(historyListener)
      recorder.attachConnection(mock.connection)

      recorder.record({ type: `cycle/${cycle}` }, { cycle })
      recorder.runInTransaction(() => {
        recorder.record({ type: 'tx/a' })
        recorder.record({ type: 'tx/b' })
      })

      const report: RecorderDisposeResult = recorder.dispose()
      expect(report.disposed).toBe(true)
      expect(report.alreadyDisposed).toBe(false)
      expect(report.resultListenersRemoved).toBe(1)
      expect(report.historyListenersRemoved).toBe(1)
      expect(report.subscriptionsRemoved).toBe(1)
      expect(report.historyEntriesCleared).toBe(3)
      expect(mock.unsubscribe).toHaveBeenCalledTimes(1)

      // Post-dispose recording is a safe skipped outcome, no throw.
      const after = recorder.record({ type: 'after-dispose' })
      expect(after.status).toBe('skipped')
      // Repeat dispose is confirmable and idempotent.
      const secondReport = recorder.dispose()
      expect(secondReport.disposed).toBe(true)
      expect(secondReport.alreadyDisposed).toBe(true)
    }
  })

  it('Symbol.dispose releases the recorder', () => {
    const recorder = createDevToolsRecorder()
    recorder.record({ type: 'x' })
    const report = recorder[Symbol.dispose]()
    expect(report.disposed).toBe(true)
    expect(recorder.disposed).toBe(true)
  })
})

describe('createDevToolsRecordingMiddleware and entry-point aliases', () => {
  it('records through the middleware chain and suppresses replay actions', () => {
    const recorder = createDevToolsRecorder()
    const middleware = createDevToolsRecordingMiddleware({ recorder })
    const reducer = (state = { n: 0 }, action: { type: string }) =>
      action.type === 'inc' ? { n: state.n + 1 } : state
    const store = createStore(reducer, applyMiddleware(middleware))

    store.dispatch({ type: 'inc' })
    expect(store.getState()).toEqual({ n: 1 })
    expect(recorder.historyLength).toBe(1)
    expect(recorder.getHistory()[0]?.state?.value).toEqual({ n: 1 })

    store.dispatch({ type: '@@redux-devtools/JUMP_TO_STATE' })
    expect(recorder.historyLength).toBe(1)

    // The alias factory is the same implementation shape.
    const aliasMiddleware = createDevToolsSafeRecordingMiddleware({
      recorder: createDevToolsRecorder(),
    })
    expect(typeof aliasMiddleware).toBe('function')

    const report = recorder.dispose()
    expect(report.disposed).toBe(true)
  })

  it('exposes the full API through the feature-named barrel and package namespace', async () => {
    expect(typeof SafeRecordingBarrel.createDevToolsRecorder).toBe('function')
    expect(typeof SafeRecordingBarrel.summarizeSafe).toBe('function')
    expect(typeof SafeRecordingBarrel.createTransactionBatcher).toBe('function')

    const toolkit = await import('@reduxjs/toolkit')
    expect(typeof toolkit.createDevToolsSafeRecordingMiddleware).toBe(
      'function',
    )
    expect(typeof toolkit.createDevToolsSafeRecorder).toBe('function')
    expect(typeof toolkit.safeSerialize).toBe('function')
    expect(toolkit.devtoolsSafeRecording).toBeDefined()
    expect(typeof toolkit.devtoolsSafeRecording.createDevToolsRecorder).toBe(
      'function',
    )
  })
})
