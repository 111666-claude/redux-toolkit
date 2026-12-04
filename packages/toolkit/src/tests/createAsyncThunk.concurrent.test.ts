import { promiseWithResolvers } from '@internal/utils'
import type { UnknownAction } from '@reduxjs/toolkit'
import { configureStore, createAsyncThunk } from '@reduxjs/toolkit'

const getNewStore = () =>
  configureStore({
    reducer(actions: UnknownAction[] = [], action) {
      return [...actions, action]
    },
  })

describe('createAsyncThunk shared requests (requestKey)', () => {
  test('concurrent dispatches with the same requestKey share one payload creator run', async () => {
    const { promise, resolve } = promiseWithResolvers<string>()
    const payloadCreator = vi.fn((_: void) => promise)
    const thunk = createAsyncThunk('test', payloadCreator, {
      requestKey: () => 'search:redux',
    })
    const store = getNewStore()

    const p1 = store.dispatch(thunk())
    const p2 = store.dispatch(thunk())
    const p3 = store.dispatch(thunk())

    expect(payloadCreator).toHaveBeenCalledOnce()
    // Every waiter got its own independent requestId.
    const ids = new Set([p1.requestId, p2.requestId, p3.requestId])
    expect(ids.size).toBe(3)

    resolve('done')

    const [r1, r2, r3] = await Promise.all([p1, p2, p3])
    for (const result of [r1, r2, r3]) {
      expect(thunk.fulfilled.match(result)).toBe(true)
      expect(result.payload).toBe('done')
    }
    // Each waiter still carries its own identity on its resolved action.
    expect(r1.meta.requestId).toBe(p1.requestId)
    expect(r2.meta.requestId).toBe(p2.requestId)
    expect(r3.meta.requestId).toBe(p3.requestId)
    expect(payloadCreator).toHaveBeenCalledOnce()
  })

  test('the shared work dispatches one pending, but every waiter gets a terminal action', async () => {
    const { promise, resolve } = promiseWithResolvers<string>()
    const thunk = createAsyncThunk('test', () => promise, {
      requestKey: () => 'k',
    })
    const store = getNewStore()

    const p1 = store.dispatch(thunk())
    const p2 = store.dispatch(thunk())
    resolve('value')
    await Promise.all([p1, p2])

    const actions = store.getState()
    // A single underlying run means a single `pending` counter increment, so
    // repeated dispatches cannot inflate the pending count.
    expect(actions.filter((a) => a.type === 'test/pending')).toHaveLength(1)
    // Each waiter still receives its own observable terminal action.
    expect(actions.filter((a) => a.type === 'test/fulfilled')).toHaveLength(2)
  })

  test('different requestKeys never share a request', async () => {
    const payloadCreator = vi.fn(async (key: string) => key.toUpperCase())
    const thunk = createAsyncThunk('test', payloadCreator, {
      requestKey: (key) => key,
    })
    const store = getNewStore()

    const [a, b] = await Promise.all([
      store.dispatch(thunk('one')),
      store.dispatch(thunk('two')),
    ])

    expect(payloadCreator).toHaveBeenCalledTimes(2)
    expect(a.payload).toBe('ONE')
    expect(b.payload).toBe('TWO')
  })

  test('without requestKey, concurrent dispatches stay independent', async () => {
    const payloadCreator = vi.fn(async () => 1)
    const thunk = createAsyncThunk('test', payloadCreator)
    const store = getNewStore()

    await Promise.all([store.dispatch(thunk()), store.dispatch(thunk())])
    expect(payloadCreator).toHaveBeenCalledTimes(2)
  })

  test('returning undefined from requestKey opts out of sharing', async () => {
    const payloadCreator = vi.fn(async () => 1)
    const thunk = createAsyncThunk('test', payloadCreator, {
      requestKey: () => undefined,
    })
    const store = getNewStore()

    await Promise.all([store.dispatch(thunk()), store.dispatch(thunk())])
    expect(payloadCreator).toHaveBeenCalledTimes(2)
  })

  test('aborting one waiter cancels the shared request for every waiter', async () => {
    const thunk = createAsyncThunk(
      'test',
      (_: void, { signal }) =>
        new Promise<string>((resolve, reject) => {
          signal.addEventListener('abort', () =>
            reject(Object.assign(new Error('Aborted'), { name: 'AbortError' })),
          )
        }),
      { requestKey: () => 'k' },
    )
    const store = getNewStore()

    const p1 = store.dispatch(thunk())
    const p2 = store.dispatch(thunk())
    p1.abort('shared-cancel')

    const [r1, r2] = (await Promise.all([p1, p2])) as any[]
    expect(thunk.rejected.match(r1)).toBe(true)
    expect(thunk.rejected.match(r2)).toBe(true)
    expect(r1.meta.aborted).toBe(true)
    expect(r2.meta.aborted).toBe(true)
    expect(r1.error.name).toBe('AbortError')
    expect(r1.error.message).toBe('shared-cancel')
  })

  test('followers observe a shared business rejection with their own identity', async () => {
    const boom = new Error('boom')
    const thunk = createAsyncThunk(
      'test',
      async () => {
        throw boom
      },
      { requestKey: () => 'k' },
    )
    const store = getNewStore()

    const p1 = store.dispatch(thunk())
    const p2 = store.dispatch(thunk())
    const [r1, r2] = (await Promise.all([p1, p2])) as any[]

    expect(thunk.rejected.match(r1)).toBe(true)
    expect(thunk.rejected.match(r2)).toBe(true)
    expect(r1.meta.aborted).toBe(false)
    expect(r2.meta.aborted).toBe(false)
    expect(r1.error.message).toBe('boom')
    expect(r2.error.message).toBe('boom')
    expect(r1.meta.requestId).toBe(p1.requestId)
    expect(r2.meta.requestId).toBe(p2.requestId)
  })

  test('repeated dispatches do not leave an in-flight entry after settling', async () => {
    const thunk = createAsyncThunk('test', async (n: number) => n, {
      requestKey: () => 'k',
    })
    const store = getNewStore()

    // A shared run settles and frees its entry, then a later dispatch with the
    // same key starts a fresh payload creator rather than joining a dead entry.
    const first = store.dispatch(thunk(1))
    const joined = store.dispatch(thunk(1))
    await Promise.all([first, joined])

    const again = store.dispatch(thunk(1))
    const result = await again
    expect(result.payload).toBe(1)
    expect(result.meta.requestId).toBe(again.requestId)
  })

  test('a result from a stale generation cannot overwrite the newest dispatch', async () => {
    // The first request is aborted before it settles, then a newer dispatch for
    // the same key runs to completion. The aborted request's late rejection
    // must not replace the newer fulfilled result.
    const { promise: slow, reject: rejectSlow } = promiseWithResolvers<string>()
    const payloadCreator = vi.fn((n: number) =>
      n === 1 ? slow : Promise.resolve('fresh'),
    )
    const thunk = createAsyncThunk('test', payloadCreator, {
      requestKey: () => 'k',
    })
    const store = getNewStore()

    const stale = store.dispatch(thunk(1))
    stale.abort('stale-cancel')
    rejectSlow(Object.assign(new Error('Aborted'), { name: 'AbortError' }))
    const staleResult = await stale
    expect(thunk.rejected.match(staleResult)).toBe(true)

    const fresh = store.dispatch(thunk(2))
    const freshResult = await fresh
    expect(thunk.fulfilled.match(freshResult)).toBe(true)
    expect(freshResult.payload).toBe('fresh')

    // The last terminal action for the key is the newer fulfilled action.
    const terminal = store
      .getState()
      .filter((a) => a.type === 'test/fulfilled' || a.type === 'test/rejected')
    expect(terminal[terminal.length - 1].type).toBe('test/fulfilled')
  })

  test('each waiter can unwrap the shared result independently', async () => {
    const thunk = createAsyncThunk('test', async () => 'value', {
      requestKey: () => 'k',
    })
    const store = getNewStore()

    const p1 = store.dispatch(thunk())
    const p2 = store.dispatch(thunk())
    await expect(p1.unwrap()).resolves.toBe('value')
    await expect(p2.unwrap()).resolves.toBe('value')
  })

  test('each waiter can unwrap a shared rejection independently', async () => {
    const thunk = createAsyncThunk(
      'test',
      (_: void, { rejectWithValue }) => rejectWithValue('nope'),
      { requestKey: () => 'k' },
    )
    const store = getNewStore()

    const p1 = store.dispatch(thunk())
    const p2 = store.dispatch(thunk())
    await expect(p1.unwrap()).rejects.toBe('nope')
    await expect(p2.unwrap()).rejects.toBe('nope')
  })
})

describe('createAsyncThunk timeout', () => {
  test('a timeout rejects with a TimeoutError distinct from an abort', async () => {
    const thunk = createAsyncThunk(
      'test',
      (_: void, { signal }) =>
        new Promise<void>((resolve, reject) => {
          signal.addEventListener('abort', () =>
            reject(signal.reason ?? new Error('aborted')),
          )
        }),
      { timeout: 20 },
    )
    const store = getNewStore()

    const result: any = await store.dispatch(thunk())
    expect(thunk.rejected.match(result)).toBe(true)
    expect(result.error.name).toBe('TimeoutError')
    // A timeout is still surfaced through the abort channel of the signal.
    expect(result.meta.aborted).toBe(false)
    expect(result.meta.condition).toBe(false)
  })

  test('a timeout is distinguishable from a manual abort and a business reject', async () => {
    const aborting = createAsyncThunk(
      'abort',
      (_: void, { signal }) =>
        new Promise<void>((_, reject) => {
          signal.addEventListener('abort', () =>
            reject(Object.assign(new Error('Aborted'), { name: 'AbortError' })),
          )
        }),
    )
    const timingOut = createAsyncThunk(
      'timeout',
      (_: void, { signal }) =>
        new Promise<void>((_, reject) => {
          signal.addEventListener('abort', () => reject(signal.reason))
        }),
      { timeout: 20 },
    )
    const business = createAsyncThunk('biz', async () => {
      throw new Error('Panic!')
    })
    const store = getNewStore()

    const aborted = store.dispatch(aborting())
    aborted.abort('manual')
    const abortResult: any = await aborted
    const timeoutResult: any = await store.dispatch(timingOut())
    const businessResult: any = await store.dispatch(business())

    expect(abortResult.error.name).toBe('AbortError')
    expect(abortResult.error.message).toBe('manual')
    expect(timeoutResult.error.name).toBe('TimeoutError')
    expect(businessResult.error.name).toBe('Error')
    expect(businessResult.error.message).toBe('Panic!')
  })

  test('settling early clears the timeout timer so nothing is left running', async () => {
    const clearTimeoutSpy = vi.spyOn(globalThis, 'clearTimeout')
    try {
      const thunk = createAsyncThunk('test', async () => 'fast', {
        timeout: 50,
      })
      const store = getNewStore()

      const result = await store.dispatch(thunk())
      expect(thunk.fulfilled.match(result)).toBe(true)

      // The timeout timer armed for this request must be released on settle,
      // so no background timer survives the dispatch.
      expect(clearTimeoutSpy).toHaveBeenCalled()
      const late = store.getState().filter((a) => a.type === 'test/rejected')
      expect(late).toHaveLength(0)
    } finally {
      clearTimeoutSpy.mockRestore()
    }
  })
})
