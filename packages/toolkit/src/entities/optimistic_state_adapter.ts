import { createNextState } from '../immerImports'
import type {
  DraftableEntityState,
  EntityId,
  EntityStateAdapter,
  IdSelector,
  OptimisticApplyStatus,
  OptimisticChange,
  OptimisticConfirmStatus,
  OptimisticEntityState,
  OptimisticEntityStateAdapter,
  OptimisticMutationId,
  OptimisticPatch,
  OptimisticResult,
  OptimisticRollbackStatus,
  PreventAny,
} from './models'
import { isDraftTyped } from './state_adapter'
import { getCurrent, selectIdValue } from './utils'

function shallowEqualEntity(a: unknown, b: unknown): boolean {
  if (a === b) {
    return true
  }
  if (typeof a !== 'object' || a === null || typeof b !== 'object' || b === null) {
    return false
  }
  const aKeys = Object.keys(a)
  const bKeys = Object.keys(b)
  if (aKeys.length !== bKeys.length) {
    return false
  }
  return aKeys.every(
    (key) =>
      (a as Record<string, unknown>)[key] === (b as Record<string, unknown>)[key],
  )
}

/**
 * Creates the optimistic-editing operations on top of a regular state
 * adapter. All collection mutations (insert positioning, re-sorting,
 * removal) are delegated to the base adapter so sorted and unsorted
 * behavior stays identical to the non-optimistic code paths; this factory
 * only adds the reversible patch bookkeeping plus confirm/rollback.
 */
export function createOptimisticStateAdapter<T, Id extends EntityId>(
  selectId: IdSelector<T, Id>,
  baseAdapter: EntityStateAdapter<T, Id>,
): OptimisticEntityStateAdapter<T, Id> {
  type R = DraftableEntityState<T, Id>

  function getPending(
    state: R,
  ): Record<string, OptimisticPatch<T, Id>> | undefined {
    return (state as OptimisticEntityState<T, Id>).pendingOptimistic
  }

  function dropPatch(state: R, key: string): void {
    const pending = getPending(state)
    if (!pending) {
      return
    }
    delete pending[key]
    if (Object.keys(pending).length === 0) {
      // Once nothing is pending, confirmed state must look exactly like
      // state that never went through an optimistic operation.
      delete (state as OptimisticEntityState<T, Id>).pendingOptimistic
    }
  }

  function readEntity(state: R, id: Id): T | undefined {
    const raw = (state.entities as Record<Id, T>)[id]
    return raw === undefined ? undefined : getCurrent(raw)
  }

  function applyMutably(
    state: R,
    mutationId: OptimisticMutationId,
    change: OptimisticChange<T, Id>,
  ): OptimisticApplyStatus {
    const key = String(mutationId)
    const pending = getPending(state)
    if (pending && key in pending) {
      // Duplicate submission of an already-pending operation: leave the
      // state untouched so the caller can tell it apart from a real apply.
      return 'duplicate'
    }

    const targetId =
      change.type === 'add'
        ? selectIdValue(change.entity, selectId)
        : change.type === 'update'
          ? change.update.id
          : change.id

    // Snapshot the pre-change entity and position for the reversible patch.
    const previous = readEntity(state, targetId)
    const previousIndex = getCurrent(state.ids as Id[]).indexOf(targetId)

    switch (change.type) {
      case 'add':
        baseAdapter.addOne(state, change.entity)
        break
      case 'update':
        baseAdapter.updateOne(state, change.update)
        break
      case 'remove':
        baseAdapter.removeOne(state, targetId)
        break
    }

    let appliedId = targetId
    if (change.type === 'update' && previous !== undefined) {
      // The update may have renamed the entity's id.
      appliedId = selectIdValue(
        Object.assign({}, previous, change.update.changes),
        selectId,
      )
    }
    const applied =
      change.type === 'remove' ? undefined : readEntity(state, appliedId)

    const patch: OptimisticPatch<T, Id> = {
      mutationId,
      changeType: change.type,
      id: targetId,
      appliedId,
      previous,
      previousIndex,
      applied,
    }
    const writable = state as OptimisticEntityState<T, Id>
    if (!writable.pendingOptimistic) {
      writable.pendingOptimistic = {}
    }
    writable.pendingOptimistic[key] = patch

    return 'applied'
  }

  function confirmMutably(
    state: R,
    mutationId: OptimisticMutationId,
    serverEntity?: T,
  ): OptimisticConfirmStatus {
    const key = String(mutationId)
    const pending = getPending(state)
    const patch = pending?.[key]
    if (!patch) {
      return 'not-found'
    }
    // The operation is finished either way — never leave it pending.
    dropPatch(state, key)

    const current = readEntity(state, patch.appliedId)

    if (current === undefined) {
      // The entity is gone (an optimistic remove, or a local delete that
      // happened after the optimistic apply). A late server result must
      // not resurrect it — just drop the patch.
      return 'confirmed'
    }
    if (patch.applied === undefined || !shallowEqualEntity(current, patch.applied)) {
      // A newer local terminal state replaced the optimistic one (or the
      // entity was locally re-added after an optimistic remove). Refuse to
      // overwrite it with the stale server version.
      return 'kept-local'
    }

    const finalEntity = serverEntity ?? patch.applied
    if (finalEntity !== undefined) {
      const finalId = selectIdValue(finalEntity, selectId)
      if (finalId !== patch.appliedId) {
        // e.g. the server replaced a temporary id with the real one
        baseAdapter.removeOne(state, patch.appliedId)
      }
      // Only the target entity is replaced; insertion/re-sorting follows
      // the same rules as a regular `setOne`.
      baseAdapter.setOne(state, finalEntity)
    }

    return 'confirmed'
  }

  function rollbackMutably(
    state: R,
    mutationId: OptimisticMutationId,
  ): OptimisticRollbackStatus {
    const key = String(mutationId)
    const pending = getPending(state)
    const patch = pending?.[key]
    if (!patch) {
      return 'not-found'
    }
    dropPatch(state, key)

    const current = readEntity(state, patch.appliedId)

    if (patch.applied === undefined ? current !== undefined : current === undefined || !shallowEqualEntity(current, patch.applied)) {
      // The entity changed (or was re-added) after the optimistic apply —
      // a newer local terminal state wins over the rollback.
      return 'kept-local'
    }

    if (patch.previous === undefined) {
      // The optimistic change added this entity — remove it again.
      if (current !== undefined) {
        baseAdapter.removeOne(state, patch.appliedId)
      }
      return 'rolled-back'
    }

    restoreEntity(state, patch)
    return 'rolled-back'
  }

  function restoreEntity(state: R, patch: OptimisticPatch<T, Id>): void {
    const entities = state.entities as Record<Id, T>
    const ids = state.ids as Id[]

    if (patch.appliedId !== patch.id && patch.appliedId in entities) {
      // The optimistic change renamed the entity — undo the rename.
      delete entities[patch.appliedId]
      const renamedIndex = getCurrent(ids).indexOf(patch.appliedId)
      if (renamedIndex >= 0) {
        ids.splice(renamedIndex, 1)
      }
    }

    // Restore the original value, bypassing the sort comparer on purpose:
    // rollback puts the entity back at its original position, not at the
    // position its (restored) sort key would imply after other changes.
    entities[patch.id] = patch.previous as T

    const currentIds = getCurrent(ids)
    const existingIndex = currentIds.indexOf(patch.id)
    const targetIndex = Math.min(
      Math.max(patch.previousIndex, 0),
      currentIds.length,
    )
    if (existingIndex < 0) {
      ids.splice(targetIndex, 0, patch.id)
    } else if (existingIndex !== targetIndex) {
      ids.splice(existingIndex, 1)
      ids.splice(targetIndex > existingIndex ? targetIndex - 1 : targetIndex, 0, patch.id)
    }
  }

  function createOptimisticOperator<Args extends unknown[], Status extends string>(
    mutator: (state: R, ...args: Args) => Status,
  ) {
    return function operation<S extends DraftableEntityState<T, Id>>(
      state: PreventAny<S, T, Id>,
      ...args: Args
    ): OptimisticResult<S, Status> {
      if (isDraftTyped<R>(state)) {
        // Already inside a `createNextState` call (e.g. a `createSlice`
        // reducer) — mutate the draft in place.
        const status = mutator(state, ...args)
        return { state: state as S, status }
      }

      let status!: Status
      const nextState = createNextState(state as R, (draft) => {
        status = mutator(draft, ...args)
      })
      return { state: nextState as S, status }
    }
  }

  return {
    applyOptimistic: createOptimisticOperator(applyMutably),
    confirmOptimistic: createOptimisticOperator(confirmMutably),
    rollbackOptimistic: createOptimisticOperator(rollbackMutably),
  }
}
