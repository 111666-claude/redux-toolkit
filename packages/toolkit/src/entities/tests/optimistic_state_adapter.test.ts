import type {
  EntityAdapter,
  EntityState,
  OptimisticEntityState,
} from '@reduxjs/toolkit'
import {
  configureStore,
  createEntityAdapter,
  createSlice,
} from '@reduxjs/toolkit'
import type { BookModel } from './fixtures/book'
import {
  AClockworkOrange,
  AnimalFarm,
  TheGreatGatsby,
  TheHobbit,
} from './fixtures/book'

function runForBothAdapters(
  name: string,
  createAdapter: () => EntityAdapter<BookModel, string>,
) {
  describe(name, () => {
    let adapter: EntityAdapter<BookModel, string>
    let state: EntityState<BookModel, string>

    beforeEach(() => {
      adapter = createAdapter()
      state = adapter.getInitialState()
      state = adapter.addMany(state, [
        TheGreatGatsby,
        AClockworkOrange,
        AnimalFarm,
      ])
    })

    it('applies an optimistic add immediately and records a reversible patch', () => {
      const { state: next, status } = adapter.applyOptimistic(state, 'm1', {
        type: 'add',
        entity: TheHobbit,
      })

      expect(status).toBe('applied')
      expect(adapter.getSelectors().selectById(next, TheHobbit.id)).toEqual(
        TheHobbit,
      )
      expect(adapter.getSelectors().selectTotal(next)).toBe(4)
      expect(
        (next as OptimisticEntityState<BookModel, string>).pendingOptimistic
          ?.m1,
      ).toMatchObject({
        mutationId: 'm1',
        changeType: 'add',
        id: TheHobbit.id,
        previous: undefined,
        previousIndex: -1,
      })
    })

    it('treats a repeated mutation id as a duplicate and leaves state untouched', () => {
      const applied = adapter.applyOptimistic(state, 'm1', {
        type: 'add',
        entity: TheHobbit,
      })
      const duplicate = adapter.applyOptimistic(applied.state, 'm1', {
        type: 'add',
        entity: { ...TheHobbit, title: 'A Different Hobbit' },
      })

      expect(duplicate.status).toBe('duplicate')
      expect(duplicate.state).toBe(applied.state)
      expect(
        adapter.getSelectors().selectById(duplicate.state, TheHobbit.id),
      ).toEqual(TheHobbit)
    })

    it('confirm replaces only the target entity with the server version', () => {
      const applied = adapter.applyOptimistic(state, 'm1', {
        type: 'update',
        update: { id: TheGreatGatsby.id, changes: { title: 'Optimistic' } },
      })
      const serverVersion: BookModel = {
        ...TheGreatGatsby,
        title: 'The Great Gatsby (revised)',
      }
      const confirmed = adapter.confirmOptimistic(
        applied.state,
        'm1',
        serverVersion,
      )

      expect(confirmed.status).toBe('confirmed')
      const selectors = adapter.getSelectors()
      expect(selectors.selectById(confirmed.state, TheGreatGatsby.id)).toEqual(
        serverVersion,
      )
      // other entities are untouched, by reference
      expect(selectors.selectById(confirmed.state, AnimalFarm.id)).toBe(
        selectors.selectById(applied.state, AnimalFarm.id),
      )
      expect(
        (confirmed.state as OptimisticEntityState<BookModel, string>)
          .pendingOptimistic?.m1,
      ).toBeUndefined()
    })

    it('confirm without a server entity keeps the optimistic value', () => {
      const applied = adapter.applyOptimistic(state, 'm1', {
        type: 'update',
        update: { id: TheGreatGatsby.id, changes: { title: 'Optimistic' } },
      })
      const confirmed = adapter.confirmOptimistic(applied.state, 'm1')

      expect(confirmed.status).toBe('confirmed')
      expect(
        adapter.getSelectors().selectById(confirmed.state, TheGreatGatsby.id)
          ?.title,
      ).toBe('Optimistic')
    })

    it('confirm maps a temporary id to the server-assigned id', () => {
      const temp: BookModel = { id: 'temp-1', title: 'Draft' }
      const applied = adapter.applyOptimistic(state, 'm1', {
        type: 'add',
        entity: temp,
      })
      const saved: BookModel = { id: 'real-1', title: 'Draft' }
      const confirmed = adapter.confirmOptimistic(
        applied.state,
        'm1',
        saved,
      )

      expect(confirmed.status).toBe('confirmed')
      const selectors = adapter.getSelectors()
      expect(selectors.selectById(confirmed.state, 'temp-1')).toBeUndefined()
      expect(selectors.selectById(confirmed.state, 'real-1')).toEqual(saved)
      expect(selectors.selectTotal(confirmed.state)).toBe(4)
    })

    it('refuses to overwrite a newer local terminal state on confirm', () => {
      const applied = adapter.applyOptimistic(state, 'm1', {
        type: 'update',
        update: { id: TheGreatGatsby.id, changes: { title: 'Optimistic' } },
      })
      // a newer local edit lands before the server responds
      const locallyUpdated = adapter.updateOne(applied.state, {
        id: TheGreatGatsby.id,
        changes: { title: 'Local final' },
      })
      const confirmed = adapter.confirmOptimistic(
        locallyUpdated,
        'm1',
        TheGreatGatsby,
      )

      expect(confirmed.status).toBe('kept-local')
      expect(
        adapter.getSelectors().selectById(confirmed.state, TheGreatGatsby.id)
          ?.title,
      ).toBe('Local final')
      // the pending operation was still finished
      expect(
        (confirmed.state as OptimisticEntityState<BookModel, string>)
          .pendingOptimistic?.m1,
      ).toBeUndefined()
    })

    it('does not resurrect an entity that was deleted before a late confirm', () => {
      const applied = adapter.applyOptimistic(state, 'm1', {
        type: 'update',
        update: { id: TheGreatGatsby.id, changes: { title: 'Optimistic' } },
      })
      const locallyDeleted = adapter.removeOne(
        applied.state,
        TheGreatGatsby.id,
      )
      const confirmed = adapter.confirmOptimistic(
        locallyDeleted,
        'm1',
        TheGreatGatsby,
      )

      expect(confirmed.status).toBe('confirmed')
      expect(
        adapter.getSelectors().selectById(confirmed.state, TheGreatGatsby.id),
      ).toBeUndefined()
      expect(adapter.getSelectors().selectTotal(confirmed.state)).toBe(2)
    })

    it('confirm of an optimistic remove is final and cannot be resurrected', () => {
      const applied = adapter.applyOptimistic(state, 'm1', {
        type: 'remove',
        id: TheGreatGatsby.id,
      })
      expect(
        adapter.getSelectors().selectById(applied.state, TheGreatGatsby.id),
      ).toBeUndefined()

      const confirmed = adapter.confirmOptimistic(
        applied.state,
        'm1',
        TheGreatGatsby,
      )
      expect(confirmed.status).toBe('confirmed')
      expect(
        adapter.getSelectors().selectById(confirmed.state, TheGreatGatsby.id),
      ).toBeUndefined()
    })

    it('rolls back an optimistic add by removing the entity', () => {
      const applied = adapter.applyOptimistic(state, 'm1', {
        type: 'add',
        entity: TheHobbit,
      })
      const rolledBack = adapter.rollbackOptimistic(applied.state, 'm1')

      expect(rolledBack.status).toBe('rolled-back')
      expect(rolledBack.state).toEqual(state)
    })

    it('rolls back an optimistic update to the original value and position', () => {
      const applied = adapter.applyOptimistic(state, 'm1', {
        type: 'update',
        update: { id: TheGreatGatsby.id, changes: { title: 'ZZZ Moved' } },
      })
      const rolledBack = adapter.rollbackOptimistic(applied.state, 'm1')

      expect(rolledBack.status).toBe('rolled-back')
      expect(rolledBack.state.ids).toEqual(state.ids)
      expect(rolledBack.state.entities).toEqual(state.entities)
    })

    it('rolls back an optimistic remove by restoring the entity at its original index', () => {
      const originalIndex = state.ids.indexOf(AClockworkOrange.id)
      const applied = adapter.applyOptimistic(state, 'm1', {
        type: 'remove',
        id: AClockworkOrange.id,
      })
      // more churn after the optimistic remove
      const withMore = adapter.addOne(applied.state, TheHobbit)
      const rolledBack = adapter.rollbackOptimistic(withMore, 'm1')

      expect(rolledBack.status).toBe('rolled-back')
      const selectors = adapter.getSelectors()
      expect(selectors.selectById(rolledBack.state, AClockworkOrange.id)).toEqual(
        AClockworkOrange,
      )
      expect(rolledBack.state.ids.indexOf(AClockworkOrange.id)).toBe(
        originalIndex,
      )
      expect(selectors.selectById(rolledBack.state, TheHobbit.id)).toEqual(
        TheHobbit,
      )
    })

    it('rolls back an optimistic id rename to the original id and position', () => {
      const applied = adapter.applyOptimistic(state, 'm1', {
        type: 'update',
        update: {
          id: TheGreatGatsby.id,
          changes: { id: 'renamed', title: 'Optimistic' },
        },
      })
      expect(
        adapter.getSelectors().selectById(applied.state, 'renamed'),
      ).toBeDefined()

      const rolledBack = adapter.rollbackOptimistic(applied.state, 'm1')
      expect(rolledBack.status).toBe('rolled-back')
      expect(rolledBack.state.ids).toEqual(state.ids)
      expect(rolledBack.state.entities).toEqual(state.entities)
    })

    it('refuses to roll back over a newer local terminal state', () => {
      const applied = adapter.applyOptimistic(state, 'm1', {
        type: 'update',
        update: { id: TheGreatGatsby.id, changes: { title: 'Optimistic' } },
      })
      const locallyUpdated = adapter.updateOne(applied.state, {
        id: TheGreatGatsby.id,
        changes: { title: 'Local final' },
      })
      const rolledBack = adapter.rollbackOptimistic(locallyUpdated, 'm1')

      expect(rolledBack.status).toBe('kept-local')
      expect(
        adapter.getSelectors().selectById(rolledBack.state, TheGreatGatsby.id)
          ?.title,
      ).toBe('Local final')
    })

    it('returns not-found for unknown mutation ids without touching state', () => {
      const confirmed = adapter.confirmOptimistic(state, 'nope')
      expect(confirmed.status).toBe('not-found')
      expect(confirmed.state).toBe(state)

      const rolledBack = adapter.rollbackOptimistic(state, 'nope')
      expect(rolledBack.status).toBe('not-found')
      expect(rolledBack.state).toBe(state)
    })

    it('a second confirm of the same mutation is a distinguishable no-op', () => {
      const applied = adapter.applyOptimistic(state, 'm1', {
        type: 'add',
        entity: TheHobbit,
      })
      const first = adapter.confirmOptimistic(applied.state, 'm1')
      expect(first.status).toBe('confirmed')

      const second = adapter.confirmOptimistic(first.state, 'm1')
      expect(second.status).toBe('not-found')
      expect(second.state).toBe(first.state)
    })

    it('accepts numeric mutation ids', () => {
      const applied = adapter.applyOptimistic(state, 42, {
        type: 'add',
        entity: TheHobbit,
      })
      expect(applied.status).toBe('applied')
      const duplicate = adapter.applyOptimistic(applied.state, '42' as any, {
        type: 'add',
        entity: TheHobbit,
      })
      expect(duplicate.status).toBe('duplicate')
      const confirmed = adapter.confirmOptimistic(applied.state, 42)
      expect(confirmed.status).toBe('confirmed')
    })

    it('keeps normal CRUD and selectors working alongside pending operations', () => {
      const applied = adapter.applyOptimistic(state, 'm1', {
        type: 'add',
        entity: TheHobbit,
      })
      const updated = adapter.updateOne(applied.state, {
        id: AnimalFarm.id,
        changes: { author: 'George Orwell' },
      })
      const upserted = adapter.upsertMany(updated, [
        { id: 'new-1', title: 'Bulk 1' },
        { id: 'new-2', title: 'Bulk 2' },
      ])

      const selectors = adapter.getSelectors()
      expect(selectors.selectTotal(upserted)).toBe(6)
      expect(selectors.selectById(upserted, AnimalFarm.id)?.author).toBe(
        'George Orwell',
      )
      // the pending operation is still tracked and can be finished
      const confirmed = adapter.confirmOptimistic(upserted, 'm1')
      expect(confirmed.status).toBe('confirmed')
      expect(selectors.selectById(confirmed.state, TheHobbit.id)).toEqual(
        TheHobbit,
      )
    })

    it('works with state that predates the pendingOptimistic key', () => {
      // "old" data has no pendingOptimistic key at all
      const legacy: EntityState<BookModel, string> = {
        ids: [TheGreatGatsby.id],
        entities: { [TheGreatGatsby.id]: TheGreatGatsby },
      }
      const confirmed = adapter.confirmOptimistic(legacy, 'old-request')
      expect(confirmed.status).toBe('not-found')
      expect(confirmed.state).toBe(legacy)

      const applied = adapter.applyOptimistic(legacy, 'new-request', {
        type: 'add',
        entity: TheHobbit,
      })
      expect(applied.status).toBe('applied')
      expect(
        adapter.getSelectors().selectById(applied.state, TheHobbit.id),
      ).toEqual(TheHobbit)
    })
  })
}

runForBothAdapters('Optimistic adapter (unsorted)', () =>
  createEntityAdapter<BookModel, string>({
    selectId: (book) => book.id,
  }),
)

runForBothAdapters('Optimistic adapter (sorted)', () =>
  createEntityAdapter<BookModel, string>({
    selectId: (book) => book.id,
    sortComparer: (a, b) => a.title.localeCompare(b.title),
  }),
)

describe('Optimistic adapter (sorted specifics)', () => {
  let adapter: EntityAdapter<BookModel, string>
  let state: EntityState<BookModel, string>

  beforeEach(() => {
    adapter = createEntityAdapter<BookModel, string>({
      selectId: (book) => book.id,
      sortComparer: (a, b) => a.title.localeCompare(b.title),
    })
    state = adapter.addMany(adapter.getInitialState(), [
      TheGreatGatsby,
      AClockworkOrange,
      AnimalFarm,
    ])
  })

  it('re-sorts on confirm when the server entity changes the sort key', () => {
    const applied = adapter.applyOptimistic(state, 'm1', {
      type: 'update',
      update: { id: AnimalFarm.id, changes: { title: 'Animal Farm' } },
    })
    const serverVersion: BookModel = { id: AnimalFarm.id, title: 'Zebras' }
    const confirmed = adapter.confirmOptimistic(
      applied.state,
      'm1',
      serverVersion,
    )

    expect(confirmed.status).toBe('confirmed')
    expect(confirmed.state.ids).toEqual([
      AClockworkOrange.id,
      TheGreatGatsby.id,
      AnimalFarm.id,
    ])
    expect(confirmed.state.entities[AnimalFarm.id]).toEqual(serverVersion)
  })

  it('restores the pre-optimistic sort order on rollback', () => {
    const applied = adapter.applyOptimistic(state, 'm1', {
      type: 'update',
      update: { id: AClockworkOrange.id, changes: { title: 'ZZZ' } },
    })
    // optimistic change moved the entity to the end
    expect(applied.state.ids[applied.state.ids.length - 1]).toBe(
      AClockworkOrange.id,
    )

    const rolledBack = adapter.rollbackOptimistic(applied.state, 'm1')
    expect(rolledBack.status).toBe('rolled-back')
    expect(rolledBack.state.ids).toEqual(state.ids)
    expect(rolledBack.state.entities).toEqual(state.entities)
  })
})

describe('Optimistic adapter in a slice', () => {
  const adapter = createEntityAdapter<BookModel, string>({
    selectId: (book) => book.id,
    sortComparer: (a, b) => a.title.localeCompare(b.title),
  })

  const slice = createSlice({
    name: 'books',
    initialState: adapter.getInitialState(),
    reducers: (create) => ({
      optimisticAdd: create.preparedReducer(
        (entity: BookModel) => ({
          payload: { mutationId: `add-${entity.id}`, entity },
        }),
        (state, action) => {
          adapter.applyOptimistic(state, action.payload.mutationId, {
            type: 'add',
            entity: action.payload.entity,
          })
        },
      ),
      confirm: create.reducer<{ mutationId: string; entity: BookModel }>(
        (state, action) => {
          adapter.confirmOptimistic(
            state,
            action.payload.mutationId,
            action.payload.entity,
          )
        },
      ),
      cancel: create.reducer<{ mutationId: string }>((state, action) => {
        adapter.rollbackOptimistic(state, action.payload.mutationId)
      }),
    }),
  })

  it('applies, confirms and rolls back inside reducers without polluting confirmed state', () => {
    const store = configureStore({ reducer: slice.reducer })
    const selectors = adapter.getSelectors(
      (root: ReturnType<typeof store.getState>) => root,
    )

    store.dispatch(slice.actions.optimisticAdd(TheHobbit))
    expect(selectors.selectById(store.getState(), TheHobbit.id)).toEqual(
      TheHobbit,
    )

    // active cancellation restores the confirmed state exactly
    store.dispatch(slice.actions.cancel({ mutationId: `add-${TheHobbit.id}` }))
    expect(selectors.selectById(store.getState(), TheHobbit.id)).toBeUndefined()
    expect(store.getState()).toEqual(adapter.getInitialState())

    // success path
    store.dispatch(slice.actions.optimisticAdd(TheHobbit))
    const saved: BookModel = { ...TheHobbit, title: 'The Hobbit (saved)' }
    store.dispatch(
      slice.actions.confirm({
        mutationId: `add-${TheHobbit.id}`,
        entity: saved,
      }),
    )
    expect(selectors.selectById(store.getState(), TheHobbit.id)).toEqual(saved)
    expect(
      (store.getState() as OptimisticEntityState<BookModel, string>)
        .pendingOptimistic,
    ).toBeUndefined()
  })
})
