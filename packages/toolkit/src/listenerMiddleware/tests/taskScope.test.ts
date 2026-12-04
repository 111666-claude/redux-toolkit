import type { PayloadAction, UnknownAction } from '@reduxjs/toolkit'
import {
  configureStore,
  createAction,
  createListenerMiddleware,
  createSlice,
  TaskAbortError,
} from '@reduxjs/toolkit'
import { listenerCancelled, taskCancelled, taskCompleted } from '../exceptions'

function delay(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

// @see https://deno.land/std@0.95.0/async/deferred.ts (MIT)
export interface Deferred<T> extends Promise<T> {
  resolve(value?: T | PromiseLike<T>): void
  reject(reason?: any): void
}

/** Creates a Promise with the `reject` and `resolve` functions
 * placed as methods on the promise object itself. */
function deferred<T>(): Deferred<T> {
  let methods
  const promise = new Promise<T>((resolve, reject): void => {
    methods = { resolve, reject }
  })
  return Object.assign(promise, methods) as Deferred<T>
}

interface CounterSlice {
  value: number
}

describe('listener task scopes', () => {
  const counterSlice = createSlice({
    name: 'counter',
    initialState: { value: 0 } as CounterSlice,
    reducers: {
      increment(state) {
        state.value += 1
      },
      incrementByAmount: (state, action: PayloadAction<number>) => {
        state.value += action.payload
      },
    },
  })
  const { increment, incrementByAmount } = counterSlice.actions

  function setup(onError = vi.fn()) {
    const listenerMiddleware = createListenerMiddleware({ onError })
    const store = configureStore({
      reducer: counterSlice.reducer,
      middleware: (gDM) => gDM().prepend(listenerMiddleware.middleware),
    })
    return { store, listenerMiddleware, onError }
  }

  describe('guarded dispatch', () => {
    test('a forked task cannot dispatch after the middleware is torn down', async () => {
      const { store, listenerMiddleware } = setup()
      const release = deferred<void>()
      const blockedError = deferred<unknown>()
      const effectDone = deferred<void>()

      listenerMiddleware.startListening({
        actionCreator: increment,
        effect: (_, listenerApi) => {
          listenerApi.fork(async (forkApi) => {
            // A wait that is not cancellation-aware keeps the async function
            // alive after the scope's signal has already aborted.
            await release
            try {
              forkApi.dispatch(incrementByAmount(100))
              blockedError.resolve('dispatched')
            } catch (error) {
              blockedError.resolve(error)
            }
          })
          // Keep the effect alive so teardown cancels an active scope.
          return effectDone
        },
      })

      store.dispatch(increment())
      await delay(0)

      // Component unmount / store teardown: cancel every running scope while
      // the listener effect is still alive.
      listenerMiddleware.clearListeners()
      await delay(0)

      release.resolve()
      const error = await blockedError
      effectDone.resolve()

      expect(error).toBeInstanceOf(TaskAbortError)
      expect((error as TaskAbortError).code).toBe(listenerCancelled)
      // The triggering increment remains the only state change: no half-update.
      expect(store.getState()).toEqual({ value: 1 })
    })

    test('a forked task cannot dispatch after it was cancelled directly', async () => {
      const { store, listenerMiddleware } = setup()
      const release = deferred<void>()
      const blockedError = deferred<unknown>()
      const effectDone = deferred<void>()

      listenerMiddleware.startListening({
        actionCreator: increment,
        effect: async (_, listenerApi) => {
          const forkedTask = listenerApi.fork(async (forkApi) => {
            // Not cancellation-aware: the async function stays alive after
            // its own controller has been aborted by forkedTask.cancel().
            await release
            try {
              forkApi.dispatch(incrementByAmount(100))
              blockedError.resolve('dispatched')
            } catch (error) {
              blockedError.resolve(error)
            }
          })
          await delay(10)
          forkedTask.cancel()
          // Keep the parent scope alive while the cancelled task resumes.
          await effectDone
        },
      })

      store.dispatch(increment())
      await delay(20)

      release.resolve()
      const error = await blockedError
      effectDone.resolve()

      expect(error).toBeInstanceOf(TaskAbortError)
      expect((error as TaskAbortError).code).toBe(taskCancelled)
      expect(store.getState()).toEqual({ value: 1 })
    })

    test('a forked task cannot dispatch from a detached continuation after it failed', async () => {
      const onError = vi.fn()
      const middleware = createListenerMiddleware({ onError })
      const store = configureStore({
        reducer: counterSlice.reducer,
        middleware: (gDM) => gDM().prepend(middleware.middleware),
      })
      const failure = new Error('fork failed')
      const blockedError = deferred<unknown>()

      middleware.startListening({
        actionCreator: increment,
        effect: (_, listenerApi) => {
          listenerApi.fork(
            async (forkApi) => {
              // Detached continuation outliving the task itself.
              delay(20).then(() => {
                try {
                  forkApi.dispatch(incrementByAmount(100))
                  blockedError.resolve('dispatched')
                } catch (error) {
                  blockedError.resolve(error)
                }
              })
              await delay(5)
              throw failure
            },
            { autoJoin: true },
          )
        },
      })

      store.dispatch(increment())
      const error = await blockedError

      expect(error).toBeInstanceOf(TaskAbortError)
      expect((error as TaskAbortError).code).toBe(taskCompleted)
      expect(store.getState()).toEqual({ value: 1 })
      expect(onError).toHaveBeenCalledWith(failure, { raisedBy: 'fork' })
    })

    test('the listener itself cannot dispatch a late action after cancellation', async () => {
      const { store, listenerMiddleware } = setup()
      const release = deferred<void>()
      const blockedError = deferred<unknown>()

      listenerMiddleware.startListening({
        actionCreator: increment,
        effect: async (_, listenerApi) => {
          await release
          try {
            listenerApi.dispatch(incrementByAmount(100))
            blockedError.resolve('dispatched')
          } catch (error) {
            blockedError.resolve(error)
          }
        },
      })

      store.dispatch(increment())
      await delay(0)

      listenerMiddleware.clearListeners()
      await delay(0)
      release.resolve()

      const error = await blockedError
      expect(error).toBeInstanceOf(TaskAbortError)
      expect((error as TaskAbortError).code).toBe(listenerCancelled)
      expect(store.getState()).toEqual({ value: 1 })
    })

    test('dispatch still works while a task scope is active', async () => {
      const middleware = createListenerMiddleware()
      const store = configureStore({
        reducer: counterSlice.reducer,
        middleware: (gDM) => gDM().prepend(middleware.middleware),
      })
      const done = deferred<void>()

      middleware.startListening({
        actionCreator: increment,
        effect: (_, listenerApi) => {
          listenerApi.fork((forkApi) => {
            forkApi.dispatch(incrementByAmount(10))
            forkApi.dispatch(incrementByAmount(20))
            done.resolve()
          })
        },
      })

      store.dispatch(increment())
      await done

      expect(store.getState()).toEqual({ value: 31 })
    })
  })

  describe('failure isolation between sibling tasks', () => {
    test('a rejected autoJoined fork does not stop its siblings', async () => {
      const onError = vi.fn()
      const middleware = createListenerMiddleware({ onError })
      const store = configureStore({
        reducer: counterSlice.reducer,
        middleware: (gDM) => gDM().prepend(middleware.middleware),
      })
      const siblingDone = deferred<void>()
      const firstError = new Error('first fork failed')

      middleware.startListening({
        actionCreator: increment,
        effect: (_, listenerApi) => {
          listenerApi.fork(
            async () => {
              await delay(5)
              throw firstError
            },
            { autoJoin: true },
          )
          listenerApi.fork(
            async (forkApi) => {
              await delay(15)
              forkApi.dispatch(incrementByAmount(7))
              siblingDone.resolve()
            },
            { autoJoin: true },
          )
        },
      })

      store.dispatch(increment())
      await siblingDone

      // The unrelated sibling ran to completion and its dispatch landed.
      expect(store.getState()).toEqual({ value: 8 })
      expect(onError).toHaveBeenCalledExactlyOnceWith(firstError, {
        raisedBy: 'fork',
      })
    })

    test('each rejected autoJoined fork reports its own error', async () => {
      const onError = vi.fn()
      const middleware = createListenerMiddleware({ onError })
      const store = configureStore({
        reducer: counterSlice.reducer,
        middleware: (gDM) => gDM().prepend(middleware.middleware),
      })
      const completed = deferred<void>()
      const errors = [new Error('first'), new Error('second')]

      middleware.startListening({
        actionCreator: increment,
        effect: (_, listenerApi) => {
          listenerApi.signal.addEventListener('abort', () =>
            completed.resolve(),
          )
          for (const error of errors) {
            listenerApi.fork(
              async () => {
                await delay(0)
                throw error
              },
              { autoJoin: true },
            )
          }
        },
      })

      store.dispatch(increment())
      await completed

      expect(onError.mock.calls).toEqual(
        errors.map((error) => [error, { raisedBy: 'fork' }]),
      )
    })

    test('a failed listener run does not prevent later requests from running', async () => {
      const onError = vi.fn()
      const middleware = createListenerMiddleware({ onError })
      const store = configureStore({
        reducer: counterSlice.reducer,
        middleware: (gDM) => gDM().prepend(middleware.middleware),
      })
      const failure = new Error('effect failed')

      middleware.startListening({
        actionCreator: increment,
        effect: async (_, listenerApi) => {
          if ((listenerApi.getState() as CounterSlice).value === 1) {
            throw failure
          }
          listenerApi.dispatch(incrementByAmount(10))
        },
      })

      store.dispatch(increment())
      await delay(10)
      store.dispatch(increment())
      await delay(10)

      expect(onError).toHaveBeenCalledExactlyOnceWith(failure, {
        raisedBy: 'effect',
      })
      // The second, healthy request was processed normally.
      expect(store.getState()).toEqual({ value: 12 })
    })
  })

  describe('cancellation propagation and duplicate operations', () => {
    test('cancelling the parent scope cancels every nested child', async () => {
      const middleware = createListenerMiddleware()
      const store = configureStore({
        reducer: counterSlice.reducer,
        middleware: (gDM) => gDM().prepend(middleware.middleware),
      })
      const childReasons: unknown[] = []
      const settled = deferred<void>()
      const effectDone = deferred<void>()

      middleware.startListening({
        actionCreator: increment,
        effect: (_, listenerApi) => {
          listenerApi.fork(async (forkApi) => {
            forkApi.fork(async (innerApi) => {
              innerApi.signal.addEventListener('abort', () => {
                childReasons.push(innerApi.signal.reason)
                if (childReasons.length === 2) settled.resolve()
              })
              await innerApi.delay(1_000)
            })
            forkApi.signal.addEventListener('abort', () => {
              childReasons.push(forkApi.signal.reason)
              if (childReasons.length === 2) settled.resolve()
            })
            await forkApi.delay(1_000)
          })
          // Keep the listener alive (without awaiting the fork) so teardown
          // is what cancels the task tree.
          return effectDone
        },
      })

      store.dispatch(increment())
      await delay(5)
      middleware.clearListeners()
      await settled
      effectDone.resolve()

      expect(childReasons).toEqual([listenerCancelled, listenerCancelled])
    })

    test('repeated takeLatest-style actions leave no half-updated state', async () => {
      const { store, listenerMiddleware } = setup()
      const go = createAction<number>('go')
      const values: number[] = []

      listenerMiddleware.startListening({
        actionCreator: go,
        effect: async (action, listenerApi) => {
          // Newer requests cancel the in-flight one.
          listenerApi.cancelActiveListeners()
          await listenerApi.delay(15)
          // Only a still-active run may commit its result.
          listenerApi.dispatch(incrementByAmount(action.payload))
          values.push(action.payload)
        },
      })

      store.dispatch(go(1))
      store.dispatch(go(2))
      store.dispatch(go(3))
      await delay(40)

      expect(values).toEqual([3])
      expect(store.getState()).toEqual({ value: 3 })
    })

    test('partial updates stop exactly where the scope was cancelled', async () => {
      const { store, listenerMiddleware } = setup()
      const release = deferred<void>()
      const blockedError = deferred<unknown>()

      listenerMiddleware.startListening({
        actionCreator: increment,
        effect: async (_, listenerApi) => {
          listenerApi.dispatch(incrementByAmount(10))
          await release
          try {
            listenerApi.dispatch(incrementByAmount(100))
          } catch (error) {
            blockedError.resolve(error)
          }
        },
      })

      store.dispatch(increment())
      await delay(0)
      expect(store.getState()).toEqual({ value: 11 })

      listenerMiddleware.clearListeners()
      release.resolve()
      await blockedError

      // The pre-cancellation update is kept, the post-cancellation one blocked.
      expect(store.getState()).toEqual({ value: 11 })
    })
  })

  describe('compatible behavior', () => {
    test('inline synchronous listeners dispatch as before', () => {
      const middleware = createListenerMiddleware()
      const store = configureStore({
        reducer: counterSlice.reducer,
        middleware: (gDM) => gDM().prepend(middleware.middleware),
      })

      middleware.startListening({
        actionCreator: increment,
        effect: (_, listenerApi) => {
          listenerApi.dispatch(incrementByAmount(5))
        },
      })

      store.dispatch(increment())
      expect(store.getState()).toEqual({ value: 6 })
    })

    test('thunks still pass through the guarded dispatch while active', async () => {
      const middleware = createListenerMiddleware()
      const store = configureStore({
        reducer: counterSlice.reducer,
        middleware: (gDM) => gDM().prepend(middleware.middleware),
      })
      const done = deferred<void>()

      middleware.startListening({
        actionCreator: increment,
        effect: (_, listenerApi) => {
          listenerApi.fork((forkApi) => {
            forkApi.dispatch((dispatch) => {
              dispatch(incrementByAmount(9))
            })
            done.resolve()
          })
        },
      })

      store.dispatch(increment())
      await done

      expect(store.getState()).toEqual({ value: 10 })
    })

    test('take and condition keep working within the guarded dispatch scope', async () => {
      const middleware = createListenerMiddleware()
      const store = configureStore({
        reducer: counterSlice.reducer,
        middleware: (gDM) => gDM().prepend(middleware.middleware),
      })
      const startCondition = createAction('start/condition')
      const startTake = createAction('start/take')
      const conditionResult = deferred<boolean>()
      const taken = deferred<UnknownAction>()

      middleware.startListening({
        actionCreator: startCondition,
        effect: async (_, listenerApi) => {
          conditionResult.resolve(
            await listenerApi.condition(incrementByAmount.match, 50),
          )
        },
      })
      middleware.startListening({
        actionCreator: startTake,
        effect: async (_, listenerApi) => {
          const [action] = await listenerApi.take(increment.match)
          taken.resolve(action)
          // The guarded dispatch is still available after a successful wait.
          listenerApi.dispatch(incrementByAmount(1))
        },
      })

      store.dispatch(startCondition())
      await delay(0)
      store.dispatch(incrementByAmount(2))
      expect(await conditionResult).toBe(true)

      store.dispatch(startTake())
      await delay(0)
      store.dispatch(increment())
      await taken
      await delay(0)

      expect(store.getState()).toEqual({ value: 4 })
    })

    test('a throwing predicate is still reported, not thrown through dispatch', async () => {
      const onError = vi.fn()
      const middleware = createListenerMiddleware({ onError })
      const store = configureStore({
        reducer: counterSlice.reducer,
        middleware: (gDM) => gDM().prepend(middleware.middleware),
      })
      const predicateError = new Error('predicate failed')

      middleware.startListening({
        predicate: () => {
          throw predicateError
        },
        effect: () => {},
      })

      store.dispatch(increment())
      await delay(0)

      expect(onError).toHaveBeenCalledExactlyOnceWith(predicateError, {
        raisedBy: 'predicate',
      })
      // The store still processed the triggering action normally.
      expect(store.getState()).toEqual({ value: 1 })
    })

    test('a task completed normally still settles with the task-completed reason', async () => {
      const middleware = createListenerMiddleware()
      const store = configureStore({
        reducer: counterSlice.reducer,
        middleware: (gDM) => gDM().prepend(middleware.middleware),
      })
      const reason = deferred<unknown>()

      middleware.startListening({
        actionCreator: increment,
        effect: async (_, listenerApi) => {
          // Awaited forks settle themselves before the listener completes.
          await listenerApi.fork((forkApi) => {
            forkApi.signal.addEventListener('abort', () =>
              reason.resolve(forkApi.signal.reason),
            )
          }).result
        },
      })

      store.dispatch(increment())
      expect(await reason).toBe(taskCompleted)
    })
  })
})
