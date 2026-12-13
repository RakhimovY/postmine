import { addTallies, computeSlopScore, tallyOutcomes } from './score';
import type { RoastFixture, RoastMockEvent, RoastRunHandle, RoastTally } from './types';



const PROFILE_AT = 350;
const POSTS_AT = 700;
const ANALYSIS_AT = 950;
const PER_POST = 230;
const COMPLETION_AFTER = 450;

export function startRoastRun(
  fixture: RoastFixture,
  emit: (event: RoastMockEvent) => void,
  opts: { resumeFrom?: number; priorTally?: RoastTally } = {},
): RoastRunHandle {
  let cancelled = false;
  let finished = false;
  const timers = new Set<ReturnType<typeof setTimeout>>();

  const clearAll = () => {
    for (const timer of timers) clearTimeout(timer);
    timers.clear();
  };

  const schedule = (delay: number, fn: () => void) => {
    const timer = setTimeout(() => {
      timers.delete(timer);
      if (!cancelled) fn();
    }, delay);
    timers.add(timer);
  };

  const cancel = () => {
    if (cancelled || finished) return;
    cancelled = true;
    clearAll();
    emit({ type: 'cancelled' });
  };

  const posts = fixture.posts;
  const total = posts.length;
  const resumeFrom = Math.max(0, Math.min(opts.resumeFrom ?? 0, total));
  const tally: RoastTally = { pass: 0, mixed: 0, slop: 0, context: 0, error: 0 };
  let assessed = 0;
  // A resumed retry folds the already-assessed posts into every final event,
  // so completed/partial always carry the FULL run's totals.
  const priorTally: RoastTally = opts.priorTally ?? { pass: 0, mixed: 0, slop: 0, context: 0, error: 0 };
  const priorAssessed = priorTally.pass + priorTally.mixed + priorTally.slop + priorTally.context + priorTally.error;
  // Set when the fixture's mid-run failure point is actually reached in fresh
  // run coordinates (resumeFrom + assessed); a resumed retry past that point
  // completes normally instead of failing a second time.
  let failureTriggered = false;

  const finish = () => {
    const finalTally = addTallies(priorTally, tally);
    const score = computeSlopScore(finalTally);
    if (failureTriggered && assessed === 0 && priorAssessed === 0) {
      emit({ type: 'failed', tally: finalTally, assessed: 0, total });
    } else if (failureTriggered) {
      emit({ type: 'partial', tally: finalTally, score, assessed: priorAssessed + assessed, total });
    } else {
      emit({ type: 'completed', tally: finalTally, score });
    }
    finished = true;
  };

  // Resume (retry) keeps the already-rendered profile and feed: it replays
  // only the missing assessments, so nothing loads twice.
  if (resumeFrom === 0) {
    schedule(PROFILE_AT, () => emit({ type: 'profile_loaded', profile: fixture.profile }));
    schedule(POSTS_AT, () => emit({ type: 'posts_page_loaded', posts }));
  }
  schedule(ANALYSIS_AT, () => {
    emit({ type: 'analysis_started' });

    if (fixture.failureAfter === 0) {
      failureTriggered = true;
      schedule(COMPLETION_AFTER, finish);
      return;
    }

    // Failure point in absolute post coordinates; a retry resumed past it
    // never triggers, and NO posts beyond it are scheduled - the partial
    // result is final, nothing can emit after it.
    const failureAt =
      fixture.failureAfter !== undefined && fixture.failureAfter > 0 && fixture.failureAfter < total
        ? fixture.failureAfter
        : null;
    const stopAfter = failureAt !== null && failureAt > resumeFrom ? failureAt : total;

    for (let index = resumeFrom; index < stopAfter; index += 1) {
      const at = ANALYSIS_AT + (index - resumeFrom + 1) * PER_POST;
      schedule(at, () => {
        const post = posts[index];
        assessed += 1;
        tally[post.outcome] += 1;
        emit({ type: 'post_assessed', id: post.id, outcome: post.outcome });
        if (failureAt !== null && index + 1 === failureAt) {
          failureTriggered = true;
          schedule(COMPLETION_AFTER, finish);
        } else if (index + 1 === stopAfter) {
          schedule(COMPLETION_AFTER, finish);
        }
      });
    }

    if (stopAfter === resumeFrom && failureAt === null && total === 0) {
      schedule(COMPLETION_AFTER, finish);
    } else if (stopAfter === resumeFrom) {
      // Resumed run with nothing left to replay: complete immediately.
      schedule(COMPLETION_AFTER, finish);
    }
  });

  return {
    cancel,
    get cancelled() {
      return cancelled;
    },
  };
}

/** Aggregate a list of outcomes into a tally (test/export helper). */
export { tallyOutcomes };
