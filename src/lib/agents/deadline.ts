/**
 * agents/deadline.ts - the cooperative wall-clock budget contract for the opportunity find.
 *
 * The find runs INSIDE a Vercel function with a hard maxDuration cap. A single slow stage (a hung
 * Apify run, a slow LLM classify, N sequential subreddit searches) can push the whole find past
 * that cap, and the platform then KILLS the lambda mid-run (the 504s in tonight's preview logs) -
 * which, before this, ALSO burned the anchor claim so the next reload served stale data until the
 * next 09:00/17:00 anchor.
 *
 * A Deadline is the INTERNAL budget, set BELOW the route cap: each find stage checks
 * remainingMs()/exceeded() and degrades gracefully (partial or zero results, feed marked degraded)
 * instead of running until the platform kills it. Combined with the lease (engagement.leaseOpportunityFind)
 * a rare overrun is harmless and retryable.
 */

export interface Deadline {
  /** Milliseconds left until the deadline; clamped to >= 0 (never negative). */
  remainingMs(): number;
  /** True once the budget is spent (remainingMs() === 0). Stages short-circuit on this. */
  exceeded(): boolean;
}
