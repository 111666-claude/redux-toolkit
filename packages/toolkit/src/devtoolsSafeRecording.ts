/**
 * Barrel for the safe DevTools recording feature: bounded safe summarization
 * ({@link ./devtoolsSafeSummary}) and the lifecycle-managed recorder, replay
 * guard, transaction batcher, enhancer and middleware
 * ({@link ./devtoolsRecording}).
 *
 * This file is a filename/entry-point alias for `./devtools`; both resolve to
 * the same implementation and public API.
 *
 * @public
 */
export * from './devtoolsSafeSummary'
export * from './devtoolsRecording'
