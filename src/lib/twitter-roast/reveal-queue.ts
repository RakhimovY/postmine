import type { RoastOutcome } from './types';




export const REVEAL_BASE_MS = 920;
export const REVEAL_MIN_MS = 350;
const REVEAL_CATCHUP_MS_PER_POST = 80;
const REVEAL_FREE_BACKLOG = 2;
/** Mockup phase: the stamp lands 420 of every 920 ms after the scroll starts. */
const STAMP_FRACTION = 420 / REVEAL_BASE_MS;
export const SKIP_AFTER_MS = 3000;
export const DRAIN_AFTER_TERMINAL_MS = 12_000;

export interface RevealQueue {
  /** Post ids in feed order (top of the timeline first). */
  readonly order: readonly string[];
  readonly arrived: Readonly<Record<string, RoastOutcome>>;
  readonly revealed: Readonly<Record<string, RoastOutcome>>;
  /** Feed index of the next post to reveal; every index below it is revealed or skipped. */
  readonly cursor: number;
  /** Ids passed over before they arrived; a later arrival is stamped silently. */
  readonly skipped: Readonly<Record<string, true>>;
  /** The post currently scrolled to whose stamp lands at `stampAt`. */
  readonly focus: { postId: string; feedIndex: number; outcome: RoastOutcome; stampAt: number } | null;
  /** Earliest instant the next step may start (the previous step's start + its interval). */
  readonly nextStepAt: number;
  /** Since when the cursor post has been missing while a later post was already in. */
  readonly blockedSince: number | null;
  readonly terminalAt: number | null;
}

export type RevealEffect =
  /** A step starts: follow this post (scroll tween over the interval) and swipe the hand. */
  | { kind: 'focus'; postId: string; feedIndex: number; intervalMs: number }
  /** A stamp lands. `silent` stamps change neither the scroll nor the remark. */
  | { kind: 'stamp'; postId: string; feedIndex: number; outcome: RoastOutcome; silent: boolean };

export interface RevealStep {
  queue: RevealQueue;
  effects: RevealEffect[];
  /** When to call `stepReveal` again; null = nothing is due until a new arrival or terminal. */
  wakeAt: number | null;
}

export function createRevealQueue(order: readonly string[], arrived: Readonly<Record<string, RoastOutcome>> = {}): RevealQueue {
  return {
    order,
    arrived: { ...arrived },
    revealed: {},
    cursor: 0,
    skipped: {},
    focus: null,
    nextStepAt: Number.NEGATIVE_INFINITY,
    blockedSince: null,
    terminalAt: null,
  };
}

 
export function arriveVerdict(queue: RevealQueue, postId: string, outcome: RoastOutcome): RevealQueue {
  if (queue.arrived[postId] !== undefined || !queue.order.includes(postId)) return queue;
  return { ...queue, arrived: { ...queue.arrived, [postId]: outcome } };
}

/** The run reached its terminal event: the drain deadline starts now. */
export function markTerminal(queue: RevealQueue, now: number): RevealQueue {
  return queue.terminalAt === null ? { ...queue, terminalAt: now } : queue;
}

/**
 * A retry resumes the same feed: the drain deadline is lifted and the `retried` posts (the ones
 * the server re-evaluates) no longer count as arrived, so their new verdict applies. A stamp
 * already on screen STAYS until that verdict replaces it (no blank-then-repaint); a retried post
 * the walk already passed - the in-flight focus included, which is cancelled - is stamped
 * silently where it sits when the new verdict arrives; one still ahead is walked as usual.
 */
export function resumeRevealQueue(queue: RevealQueue, retried: readonly string[] = []): RevealQueue {
  if (retried.length === 0) return { ...queue, terminalAt: null };
  const arrived = { ...queue.arrived };
  const skipped = { ...queue.skipped };
  for (const id of retried) {
    delete arrived[id];
    if (queue.order.indexOf(id) < queue.cursor) skipped[id] = true;
  }
  const focus = queue.focus !== null && retried.includes(queue.focus.postId) ? null : queue.focus;
  return { ...queue, arrived, skipped, focus, terminalAt: null };
}



export function revealSettled(queue: RevealQueue, now: number): boolean {
  return !hasPendingReveal(queue) && now >= queue.nextStepAt;
}

/** Arrived posts at or after the cursor that are not revealed yet (the in-flight focus excluded). */
export function revealBacklog(queue: RevealQueue): number {
  let backlog = 0;
  for (let index = queue.cursor; index < queue.order.length; index += 1) {
    const id = queue.order[index]!;
    if (queue.arrived[id] !== undefined && queue.revealed[id] === undefined) backlog += 1;
  }
  return backlog;
}

/** True while anything already arrived still waits for its stamp. */
export function hasPendingReveal(queue: RevealQueue): boolean {
  if (queue.focus !== null) return true;
  if (revealBacklog(queue) > 0) return true;
  return Object.keys(queue.skipped).some((id) => queue.arrived[id] !== undefined);
}

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));

/** D1 cadence for a step that starts at `now` with `backlog` posts (the starting one included). */
export function revealInterval(backlog: number, now: number, terminalAt: number | null): number {
  if (terminalAt !== null) {
    return clamp((terminalAt + DRAIN_AFTER_TERMINAL_MS - now) / Math.max(1, backlog), REVEAL_MIN_MS, REVEAL_BASE_MS);
  }
  if (backlog <= REVEAL_FREE_BACKLOG) return REVEAL_BASE_MS;
  return clamp(REVEAL_BASE_MS - REVEAL_CATCHUP_MS_PER_POST * (backlog - REVEAL_FREE_BACKLOG), REVEAL_MIN_MS, REVEAL_BASE_MS);
}

type Draft = {
  -readonly [K in keyof RevealQueue]: RevealQueue[K];
} & { revealed: Record<string, RoastOutcome>; skipped: Record<string, true> };

function draftOf(queue: RevealQueue): Draft {
  return { ...queue, revealed: { ...queue.revealed }, skipped: { ...queue.skipped } };
}

function stamp(draft: Draft, effects: RevealEffect[], postId: string, silent: boolean): void {
  const outcome = draft.arrived[postId]!;
  draft.revealed[postId] = outcome;
  effects.push({ kind: 'stamp', postId, feedIndex: draft.order.indexOf(postId), outcome, silent });
}

/** Skipped posts that arrived since: stamped silently, wherever the cursor is. */
function stampLateSkipped(draft: Draft, effects: RevealEffect[]): void {
  for (const id of Object.keys(draft.skipped)) {
    if (draft.arrived[id] === undefined) continue;
    delete draft.skipped[id];
    stamp(draft, effects, id, true);
  }
}

/** Moves the cursor past one post that is revealed, or skips it when it never arrived. */
function passCursor(draft: Draft): void {
  const id = draft.order[draft.cursor]!;
  if (draft.arrived[id] === undefined) draft.skipped[id] = true;
  draft.cursor += 1;
  draft.blockedSince = null;
}

function laterArrived(draft: Draft): boolean {
  for (let index = draft.cursor + 1; index < draft.order.length; index += 1) {
    const id = draft.order[index]!;
    if (draft.arrived[id] !== undefined && draft.revealed[id] === undefined) return true;
  }
  return false;
}

/**
 * F5: the 3000 ms skip deadline of a missing cursor post starts when a LATER arrival opens the
 * gap - also while an earlier step is still in flight - not when the walk reaches the post.
 */
function noteGap(draft: Draft, now: number): void {
  if (draft.blockedSince !== null || draft.cursor >= draft.order.length) return;
  if (draft.arrived[draft.order[draft.cursor]!] === undefined && laterArrived(draft)) draft.blockedSince = now;
}

/** Nothing to start: wake once more at the end of the running step (its post-stamp pause). */
function idle(draft: Draft, effects: RevealEffect[], now: number): RevealStep {
  return { queue: draft, effects, wakeAt: now < draft.nextStepAt ? draft.nextStepAt : null };
}

/**
 * Advances the queue to `now`: lands a due stamp, starts the next due step (or skips / waits
 * for the cursor post), and reports the effects plus the next instant anything becomes due.
 */
export function stepReveal(queue: RevealQueue, now: number): RevealStep {
  const draft = draftOf(queue);
  const effects: RevealEffect[] = [];
  stampLateSkipped(draft, effects);
  noteGap(draft, now);

  for (;;) {
    if (draft.focus !== null) {
      if (now < draft.focus.stampAt) return { queue: draft, effects, wakeAt: draft.focus.stampAt };
      const { postId } = draft.focus;
      draft.focus = null;
      stamp(draft, effects, postId, false);
    }
    // Posts an earlier flush already stamped are simply passed.
    while (draft.cursor < draft.order.length && draft.revealed[draft.order[draft.cursor]!] !== undefined) {
      draft.cursor += 1;
    }
    if (draft.cursor >= draft.order.length) return idle(draft, effects, now);
    const id = draft.order[draft.cursor]!;

    if (draft.arrived[id] === undefined) {
      if (draft.terminalAt !== null) {
        // The run is over: a post that has not arrived never will.
        passCursor(draft);
        continue;
      }
      if (!laterArrived(draft)) {
        draft.blockedSince = null;
        return idle(draft, effects, now);
      }
      const since = draft.blockedSince ?? now;
      draft.blockedSince = since;
      if (now - since < SKIP_AFTER_MS) return { queue: draft, effects, wakeAt: since + SKIP_AFTER_MS };
      passCursor(draft);
      continue;
    }

    if (now < draft.nextStepAt) return { queue: draft, effects, wakeAt: draft.nextStepAt };

    let backlog = revealBacklog(draft);
    if (draft.terminalAt !== null) {
      // Option A: whatever cannot walk at >= REVEAL_MIN_MS before the deadline is stamped now,
      // silently, from the top of the remaining feed.
      const room = Math.floor((draft.terminalAt + DRAIN_AFTER_TERMINAL_MS - now) / REVEAL_MIN_MS);
      let overflow = Math.max(0, backlog - Math.max(1, room));
      if (overflow > 0) {
        while (overflow > 0 && draft.cursor < draft.order.length) {
          const leading = draft.order[draft.cursor]!;
          if (draft.arrived[leading] !== undefined && draft.revealed[leading] === undefined) {
            stamp(draft, effects, leading, true);
            overflow -= 1;
          }
          passCursor(draft);
        }
        continue;
      }
    }
    backlog = Math.max(1, backlog);
    const intervalMs = revealInterval(backlog, now, draft.terminalAt);
    const feedIndex = draft.cursor;
    draft.focus = { postId: id, feedIndex, outcome: draft.arrived[id]!, stampAt: now + intervalMs * STAMP_FRACTION };
    draft.nextStepAt = now + intervalMs;
    draft.cursor += 1;
    draft.blockedSince = null;
    effects.push({ kind: 'focus', postId: id, feedIndex, intervalMs });
    noteGap(draft, now);
  }
}



export function flushReveal(queue: RevealQueue, keep: number, now: number, announce = false): RevealStep {
  const draft = draftOf(queue);
  const effects: RevealEffect[] = [];
  stampLateSkipped(draft, effects);
  let toStamp = Math.max(0, revealBacklog(draft) + (draft.focus !== null ? 1 : 0) - keep);
  if (toStamp === 0) {
    // Everything pending is kept - the in-flight post included. Its step restarts from `now`,
    // so the kept posts walk at cadence from the return instead of stamping on the old clock.
    if (draft.focus !== null) {
      draft.cursor = draft.focus.feedIndex;
      draft.focus = null;
      draft.blockedSince = null;
      draft.nextStepAt = now;
    }
    return { queue: draft, effects, wakeAt: null };
  }
  if (draft.focus !== null) {
    const { postId } = draft.focus;
    draft.focus = null;
    toStamp -= 1;
    stamp(draft, effects, postId, !(announce && toStamp === 0));
  }
  while (toStamp > 0 && draft.cursor < draft.order.length) {
    const id = draft.order[draft.cursor]!;
    if (draft.arrived[id] !== undefined && draft.revealed[id] === undefined) {
      toStamp -= 1;
      stamp(draft, effects, id, !(announce && toStamp === 0));
    }
    passCursor(draft);
  }
  draft.nextStepAt = now;
  return { queue: draft, effects, wakeAt: null };
}
