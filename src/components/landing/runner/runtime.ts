/**
 * runner/runtime.ts - the ONE dynamic boundary for the action-time game runtime.
 *
 * The 404 host lazy-imports THIS module (and only this module) on the first
 * user action, so game start costs exactly one extra chunk request (review
 * finding: engine/audio/sprites as three separate async entry points broke the
 * "+1 chunk max" performance contract). The static poster painter (sprites.ts)
 * ships in the 404 bundle via a normal static import instead.
 */

export { createRunnerGame } from './engine';
export type { RunnerGame, RunnerOptions, RunnerStrings } from './engine';
export { createRunnerSfx } from './audio';
export type { RunnerSfx } from './audio';
