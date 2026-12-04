import type { Draft } from '../draftTypes'
import type { PayloadAction } from '../createAction'
import type { Id } from '../tsHelpers'
import type { UncheckedIndexedAccess } from '../uncheckedindexed.js'
import type { GetSelectorsOptions } from './state_selectors'

/**
 * @public
 */
export type EntityId = number | string

/**
 * @public
 */
export type Comparer<T> = (a: T, b: T) => number

/**
 * @public
 */
export type IdSelector<T, Id extends EntityId> = (model: T) => Id

/**
 * @public
 */
export type Update<T, Id extends EntityId> = { id: Id; changes: Partial<T> }

/**
 * Removes every entity whose fields strictly equal (`===`) all of the fields in `where`.
 * Only string keys are compared. A `where` object with no string keys removes nothing.
 *
 * @public
 */
export type RemoveManyFilter<T> = { where: Partial<T> }

/**
 * @public
 */
export interface EntityState<T, Id extends EntityId> {
  ids: Id[]
  entities: Record<Id, T>
}

/**
 * Identifies a single optimistic operation so it can later be confirmed,
 * rolled back, or recognized as a duplicate submission.
 *
 * @public
 */
export type OptimisticMutationId = string | number

/**
 * A local change that is applied immediately and reconciled once the
 * server responds.
 *
 * @public
 */
export type OptimisticChange<T, Id extends EntityId> =
  | { type: 'add'; entity: T }
  | { type: 'update'; update: Update<T, Id> }
  | { type: 'remove'; id: Id }

/**
 * The reversible record of an optimistic change. Snapshots are plain
 * (non-draft) values captured when the change was applied, so a rollback
 * can restore the original entity value and its original position in
 * `ids`, and a confirm can detect whether a newer local state has since
 * replaced the optimistic one.
 *
 * @public
 */
export interface OptimisticPatch<T, Id extends EntityId> {
  mutationId: OptimisticMutationId
  changeType: 'add' | 'update' | 'remove'
  /** Id of the target entity before the change was applied. */
  id: Id
  /** Id of the entity as applied (differs from `id` if the change renamed it). */
  appliedId: Id
  /** Entity snapshot before the change, or `undefined` if it did not exist. */
  previous: T | undefined
  /** Index in `ids` before the change, or `-1` if the entity was absent. */
  previousIndex: number
  /** Entity snapshot as optimistically applied, or `undefined` for removals. */
  applied: T | undefined
}

/**
 * An {@link EntityState} that also tracks not-yet-confirmed optimistic
 * changes. The extra key is optional so that state created before this
 * capability existed keeps working unchanged.
 *
 * @public
 */
export interface OptimisticEntityState<T, Id extends EntityId>
  extends EntityState<T, Id> {
  pendingOptimistic?: Record<string, OptimisticPatch<T, Id>>
}

/**
 * Outcome of {@link OptimisticEntityStateAdapter.applyOptimistic}:
 * - `'applied'`: the change was applied and a reversible patch was recorded
 * - `'duplicate'`: an operation with the same mutation id is already
 *   pending; the state was left untouched
 *
 * @public
 */
export type OptimisticApplyStatus = 'applied' | 'duplicate'

/**
 * Outcome of {@link OptimisticEntityStateAdapter.confirmOptimistic}:
 * - `'confirmed'`: the operation is finished; the server entity (if any)
 *   replaced the optimistic one
 * - `'kept-local'`: a newer local state replaced the optimistic one since
 *   it was applied, so the (stale) server result was refused
 * - `'not-found'`: no pending operation with this mutation id
 *
 * @public
 */
export type OptimisticConfirmStatus = 'confirmed' | 'kept-local' | 'not-found'

/**
 * Outcome of {@link OptimisticEntityStateAdapter.rollbackOptimistic}:
 * - `'rolled-back'`: the original entity value and position were restored
 * - `'kept-local'`: a newer local state replaced the optimistic one since
 *   it was applied, so it was left untouched
 * - `'not-found'`: no pending operation with this mutation id
 *
 * @public
 */
export type OptimisticRollbackStatus = 'rolled-back' | 'kept-local' | 'not-found'

/**
 * The result of an optimistic adapter operation: the (possibly unchanged)
 * state plus a status that distinguishes success, cancellation and
 * duplicate or unknown submissions.
 *
 * @public
 */
export interface OptimisticResult<State, Status extends string> {
  state: State
  status: Status
}

/**
 * @public
 */
export interface EntityAdapterOptions<T, Id extends EntityId> {
  selectId?: IdSelector<T, Id>
  sortComparer?: false | Comparer<T>
}

export type PreventAny<S, T, Id extends EntityId> = true | false extends (
  S extends never ? true : false
)
  ? EntityState<T, Id>
  : S

export type DraftableEntityState<T, Id extends EntityId> =
  | EntityState<T, Id>
  | Draft<EntityState<T, Id>>

/**
 * @public
 */
export interface EntityStateAdapter<T, Id extends EntityId> {
  addOne<S extends DraftableEntityState<T, Id>>(
    state: PreventAny<S, T, Id>,
    entity: T,
  ): S
  addOne<S extends DraftableEntityState<T, Id>>(
    state: PreventAny<S, T, Id>,
    action: PayloadAction<T>,
  ): S

  addMany<S extends DraftableEntityState<T, Id>>(
    state: PreventAny<S, T, Id>,
    entities: readonly T[] | Record<Id, T>,
  ): S
  addMany<S extends DraftableEntityState<T, Id>>(
    state: PreventAny<S, T, Id>,
    entities: PayloadAction<readonly T[] | Record<Id, T>>,
  ): S

  setOne<S extends DraftableEntityState<T, Id>>(
    state: PreventAny<S, T, Id>,
    entity: T,
  ): S
  setOne<S extends DraftableEntityState<T, Id>>(
    state: PreventAny<S, T, Id>,
    action: PayloadAction<T>,
  ): S
  setMany<S extends DraftableEntityState<T, Id>>(
    state: PreventAny<S, T, Id>,
    entities: readonly T[] | Record<Id, T>,
  ): S
  setMany<S extends DraftableEntityState<T, Id>>(
    state: PreventAny<S, T, Id>,
    entities: PayloadAction<readonly T[] | Record<Id, T>>,
  ): S
  setAll<S extends DraftableEntityState<T, Id>>(
    state: PreventAny<S, T, Id>,
    entities: readonly T[] | Record<Id, T>,
  ): S
  setAll<S extends DraftableEntityState<T, Id>>(
    state: PreventAny<S, T, Id>,
    entities: PayloadAction<readonly T[] | Record<Id, T>>,
  ): S

  removeOne<S extends DraftableEntityState<T, Id>>(
    state: PreventAny<S, T, Id>,
    key: Id,
  ): S
  removeOne<S extends DraftableEntityState<T, Id>>(
    state: PreventAny<S, T, Id>,
    key: PayloadAction<Id>,
  ): S

  // The id-array overloads stay last so that `createSlice` infers their payload type
  removeMany<S extends DraftableEntityState<T, Id>>(
    state: PreventAny<S, T, Id>,
    filter: RemoveManyFilter<T>,
  ): S
  removeMany<S extends DraftableEntityState<T, Id>>(
    state: PreventAny<S, T, Id>,
    filter: PayloadAction<RemoveManyFilter<T>>,
  ): S
  removeMany<S extends DraftableEntityState<T, Id>>(
    state: PreventAny<S, T, Id>,
    keys: readonly Id[],
  ): S
  removeMany<S extends DraftableEntityState<T, Id>>(
    state: PreventAny<S, T, Id>,
    keys: PayloadAction<readonly Id[]>,
  ): S

  removeAll<S extends DraftableEntityState<T, Id>>(
    state: PreventAny<S, T, Id>,
  ): S

  updateOne<S extends DraftableEntityState<T, Id>>(
    state: PreventAny<S, T, Id>,
    update: Update<T, Id>,
  ): S
  updateOne<S extends DraftableEntityState<T, Id>>(
    state: PreventAny<S, T, Id>,
    update: PayloadAction<Update<T, Id>>,
  ): S

  updateMany<S extends DraftableEntityState<T, Id>>(
    state: PreventAny<S, T, Id>,
    updates: ReadonlyArray<Update<T, Id>>,
  ): S
  updateMany<S extends DraftableEntityState<T, Id>>(
    state: PreventAny<S, T, Id>,
    updates: PayloadAction<ReadonlyArray<Update<T, Id>>>,
  ): S

  upsertOne<S extends DraftableEntityState<T, Id>>(
    state: PreventAny<S, T, Id>,
    entity: T,
  ): S
  upsertOne<S extends DraftableEntityState<T, Id>>(
    state: PreventAny<S, T, Id>,
    entity: PayloadAction<T>,
  ): S

  upsertMany<S extends DraftableEntityState<T, Id>>(
    state: PreventAny<S, T, Id>,
    entities: readonly T[] | Record<Id, T>,
  ): S
  upsertMany<S extends DraftableEntityState<T, Id>>(
    state: PreventAny<S, T, Id>,
    entities: PayloadAction<readonly T[] | Record<Id, T>>,
  ): S
}

/**
 * Optimistic-list editing operations. Each optimistic change records a
 * reversible {@link OptimisticPatch} inside the state (under the optional
 * `pendingOptimistic` key), so it can later be confirmed against the
 * server result or rolled back to the original value and position.
 *
 * Like the other adapter methods these accept either a plain state or an
 * Immer draft; unlike them they return an {@link OptimisticResult} so that
 * success, cancellation and duplicate submissions stay distinguishable.
 *
 * @public
 */
export interface OptimisticEntityStateAdapter<T, Id extends EntityId> {
  applyOptimistic<S extends DraftableEntityState<T, Id>>(
    state: PreventAny<S, T, Id>,
    mutationId: OptimisticMutationId,
    change: OptimisticChange<T, Id>,
  ): OptimisticResult<S, OptimisticApplyStatus>

  confirmOptimistic<S extends DraftableEntityState<T, Id>>(
    state: PreventAny<S, T, Id>,
    mutationId: OptimisticMutationId,
    serverEntity?: T,
  ): OptimisticResult<S, OptimisticConfirmStatus>

  rollbackOptimistic<S extends DraftableEntityState<T, Id>>(
    state: PreventAny<S, T, Id>,
    mutationId: OptimisticMutationId,
  ): OptimisticResult<S, OptimisticRollbackStatus>
}

/**
 * @public
 */
export interface EntitySelectors<T, V, IdType extends EntityId> {
  selectIds: (state: V) => IdType[]
  selectEntities: (state: V) => Record<IdType, T>
  selectAll: (state: V) => T[]
  selectTotal: (state: V) => number
  selectById: (state: V, id: IdType) => Id<UncheckedIndexedAccess<T>>
  selectByIds: (state: V, ids: readonly IdType[]) => T[]
}

/**
 * @public
 */
export interface EntityStateFactory<T, Id extends EntityId> {
  getInitialState(
    state?: undefined,
    entities?: Record<Id, T> | readonly T[],
  ): EntityState<T, Id>
  getInitialState<S extends object>(
    state: S,
    entities?: Record<Id, T> | readonly T[],
  ): EntityState<T, Id> & S
}

/**
 * @public
 */
export interface EntityAdapter<T, Id extends EntityId>
  extends
    EntityStateAdapter<T, Id>,
    OptimisticEntityStateAdapter<T, Id>,
    EntityStateFactory<T, Id>,
    Required<EntityAdapterOptions<T, Id>> {
  getSelectors(
    selectState?: undefined,
    options?: GetSelectorsOptions,
  ): EntitySelectors<T, EntityState<T, Id>, Id>
  getSelectors<V>(
    selectState: (state: V) => EntityState<T, Id>,
    options?: GetSelectorsOptions,
  ): EntitySelectors<T, V, Id>
}
