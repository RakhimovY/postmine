


import {
  BATCH_MAX_SLOTS,
  batchEligibility,
  type BatchError,
  type BatchPlanProposal,
  type BatchSlot,
} from '@/lib/composer/batch-contract';
import {
  BATCH_MIN_GAP_SECONDS,
  BatchPlanInputError,
  allocateTodayInstants,
  remainingTodayWindow,
  resolveBatchGapMs,
  type UtcWindow,
} from '@/lib/posts/batch-time';

export { BATCH_MIN_GAP_SECONDS, BatchPlanInputError, remainingTodayWindow };
export type { UtcWindow };

const MS_PER_SECOND = 1_000;



export type BatchPlanInput = {
  nowMs: number;
  /** The user's IANA zone. "Today" is that zone's calendar date - never Almaty, never a demo date. */
  timeZone: string;
  slots: BatchSlot[];
  /** Instants already taken by this owner's scheduled posts (ISO). */
  bookedInstants: string[];
  random: () => number;
  /** Defaults to {@link BATCH_MIN_GAP_SECONDS}; a caller may widen it, never lower it. */
  minGapSeconds?: number;
};

 
export type BatchNoFit = {
  /** `[fromUtc, toUtc)`: now until the first instant of the next local day. */
  remainingWindow: UtcWindow;
  needed: number;
  /** The maximum this window can still hold under the same policy. */
  fits: number;
};

/** `past`: at or before `nowMs`. `gap`: closer than the minimum to a sibling or a booked instant. */
export type BatchPlanConflict = { slotId: string; reason: 'past' | 'gap' };

export type BatchPlanResult =
  | { ok: true; proposals: BatchPlanProposal[] }
  | { ok: false; error: Extract<BatchError, { code: 'no_fit' }>; noFit: BatchNoFit }
  | { ok: false; error: Extract<BatchError, { code: 'conflict' }>; conflicts: BatchPlanConflict[] };

/** {@link validateBatchPlan}'s answer: the conflict branch of {@link BatchPlanResult}. */
export type BatchPlanValidation = { ok: true } | Extract<BatchPlanResult, { error: { code: 'conflict' } }>;

/** An explicit Smart-schedule press: the manual rows of `previous` survive it untouched. */
export type BatchRerollInput = BatchPlanInput & { previous: BatchPlanProposal[] };

/** {@link reconcileBatchPlan}'s answer. Every current eligible slot is in exactly one list. */
export type BatchPlanReconciliation = {
  /** Kept proposals in current slot order; a manual instant is byte-identical to `previous`. */
  proposals: BatchPlanProposal[];
  /** Eligible slots that carry no time yet (a new or just-retried slot). */
  unplannedSlotIds: string[];
  /** Slots whose proposal left the active plan: settled, skipped, failed or gone. */
  droppedSlotIds: string[];
};



export function allocateBatchPlan(input: BatchPlanInput): BatchPlanResult {
  return planBatch(input, []);
}



export function rerollBatchPlan(input: BatchRerollInput): BatchPlanResult {
  return planBatch(input, input.previous);
}



export function reconcileBatchPlan(previous: BatchPlanProposal[], current: BatchSlot[]): BatchPlanReconciliation {
  const previousBySlot = indexProposals(previous);
  const proposals: BatchPlanProposal[] = [];
  const unplannedSlotIds: string[] = [];
  const droppedSlotIds: string[] = [];
  const seen = new Set<string>();

  for (const slot of current) {
    if (seen.has(slot.slotId)) throw new BatchPlanInputError(`duplicate slot ${slot.slotId}`);
    seen.add(slot.slotId);
    const kept = previousBySlot.get(slot.slotId);
    if (!batchEligibility(slot).eligible) {
      if (kept) droppedSlotIds.push(slot.slotId);
      continue;
    }
    if (!kept) {
      unplannedSlotIds.push(slot.slotId);
      continue;
    }
    proposals.push({ ...kept, ...identityOf(slot) });
  }

  for (const proposal of previous) {
    if (!seen.has(proposal.slotId)) droppedSlotIds.push(proposal.slotId);
  }
  return { proposals, unplannedSlotIds, droppedSlotIds };
}



export function validateBatchPlan(
  proposals: BatchPlanProposal[],
  bookedInstants: string[],
  nowMs: number,
): BatchPlanValidation {
  if (!Number.isFinite(nowMs)) throw new BatchPlanInputError(`nowMs must be finite, received ${String(nowMs)}`);
  const gapMs = BATCH_MIN_GAP_SECONDS * MS_PER_SECOND;
  const instants = proposals.map((proposal) => instantOf(proposal));
  const booked = bookedInstants.map((instant) => {
    const parsed = Date.parse(instant);
    if (!Number.isFinite(parsed)) throw new BatchPlanInputError(`unparseable booked instant ${JSON.stringify(instant)}`);
    return parsed;
  });

  const conflicts: BatchPlanConflict[] = [];
  for (const [index, instant] of instants.entries()) {
    const reason = instant <= nowMs ? 'past'
      : instants.some((other, otherIndex) => otherIndex !== index && Math.abs(instant - other) < gapMs) ? 'gap'
        : booked.some((other) => Math.abs(instant - other) < gapMs) ? 'gap'
          : null;
    if (reason) conflicts.push({ slotId: proposals[index].slotId, reason });
  }
  if (conflicts.length === 0) return { ok: true };
  return { ok: false, error: { code: 'conflict', slotId: conflicts[0].slotId }, conflicts };
}

/**
 * The one allocation path: keep the manual rows of `previous`, prove they are still valid,
 * then fill the automatic rows around them and around existing occupancy.
 *
 * A retained manual row SPLITS the batch into ordinal segments and BOUNDS the automatic rows
 * on either side of it: the rows before it may not pass `manual - gap`, the rows after it may
 * not start before `manual + gap`. Treating manual instants as undifferentiated occupancy is
 * not enough - it keeps the distance but loses the ORDER, which would let slot 3 be scheduled
 * before slot 2 (spec §5: "Batch auto allocation preserves post order"). When a segment has
 * no ordered fit the whole plan is refused with the contract-shaped `no_fit`; a partial or
 * out-of-order plan is never returned.
 *
 * The RETAINED MANUAL rows are validated in slot order FIRST, before any segment is
 * allocated: a reversed manual pair (an earlier ordinal carrying a later instant) is refused
 * as a `conflict/gap` rather than blessed, because the plan it would produce publishes post 3
 * before post 2. A manual row is never rewritten - it is either kept or refused.
 */
function planBatch(input: BatchPlanInput, previous: BatchPlanProposal[]): BatchPlanResult {
  assertPlannable(input.slots);
  // The gap policy is applied HERE, at the public entry, not only inside the allocator: an
  // all-manual plan enumerates no automatic segment, so the allocator would never run and an
  // out-of-policy `minGapSeconds` would silently govern the manual-clearance bounds below.
  const gapMs = resolveBatchGapMs(input.minGapSeconds);
  const manualBySlot = indexManual(previous, input.slots);
  const manual = [...manualBySlot.values()];

  const manualCheck = validateBatchPlan(manual, input.bookedInstants, input.nowMs);
  if (!manualCheck.ok) return manualCheck;

  // `manual` is in slot order, so a row whose instant disagrees with its ordinal would make
  // the batch publish out of order. This is checked HERE rather than inside
  // `validateBatchPlan`, whose frozen contract judges past/gap only and accepts rows in
  // whatever order a consumer holds them.
  const disordered: BatchPlanConflict[] = [];
  const manualInstants = manual.map((proposal) => Date.parse(proposal.proposedAtUtc));
  for (const [index, instant] of manualInstants.entries()) {
    const misplaced = manualInstants.some((other, otherIndex) => (
      otherIndex !== index && (otherIndex < index ? other >= instant : other <= instant)
    ));
    if (misplaced) disordered.push({ slotId: manual[index].slotId, reason: 'gap' });
  }
  if (disordered.length > 0) {
    return { ok: false, error: { code: 'conflict', slotId: disordered[0].slotId }, conflicts: disordered };
  }

  const remainingWindow = remainingTodayWindow(input.nowMs, input.timeZone);
  if (!remainingWindow) {
    throw new BatchPlanInputError(`no local today window for time zone ${JSON.stringify(input.timeZone)}`);
  }

  const occupancy = [...input.bookedInstants, ...manual.map((proposal) => proposal.proposedAtUtc)];

  let needed = 0;
  let fits = 0;
  let refused = false;
  const instantBySlot = new Map<string, string>();
  for (const segment of automaticSegments(input.slots, manualBySlot, gapMs)) {
    needed += segment.slots.length;
    const allocation = allocateTodayInstants({
      nowMs: input.nowMs,
      timeZone: input.timeZone,
      count: segment.slots.length,
      bookedInstants: occupancy,
      random: input.random,
      minGapSeconds: input.minGapSeconds,
      notBeforeMs: segment.notBeforeMs,
      notAfterMs: segment.notAfterMs,
    });
    if (!allocation.ok) {
      // Segments occupy disjoint ranges, so capacity is additive: keep measuring to report
      // the honest total instead of the first segment's share.
      refused = true;
      fits += allocation.fits;
      continue;
    }
    fits += segment.slots.length;
    for (const [index, slot] of segment.slots.entries()) instantBySlot.set(slot.slotId, allocation.instants[index]);
  }
  if (refused) return { ok: false, error: { code: 'no_fit' }, noFit: { remainingWindow, needed, fits } };

  const proposals = input.slots.map((slot) => {
    const kept = manualBySlot.get(slot.slotId);
    if (kept) return kept;
    const proposedAtUtc = instantBySlot.get(slot.slotId);
    if (!proposedAtUtc) throw new BatchPlanInputError(`batch allocation lost slot ${slot.slotId}`);
    return { ...identityOf(slot), proposedAtUtc, timeZone: input.timeZone, manual: false };
  });
  return { ok: true, proposals };
}

/**
 * The runs of automatic slots between retained manual rows, each carrying the inclusive
 * instant bounds its ordinal position allows. An all-manual plan yields no segment.
 */
function automaticSegments(
  slots: BatchSlot[],
  manualBySlot: Map<string, BatchPlanProposal>,
  gapMs: number,
): Array<{ slots: BatchSlot[]; notBeforeMs?: number; notAfterMs?: number }> {
  const segments: Array<{ slots: BatchSlot[]; notBeforeMs?: number; notAfterMs?: number }> = [];
  let pending: BatchSlot[] = [];
  let notBeforeMs: number | undefined;
  for (const slot of slots) {
    const kept = manualBySlot.get(slot.slotId);
    if (!kept) {
      pending.push(slot);
      continue;
    }
    const manualMs = Date.parse(kept.proposedAtUtc);
    if (pending.length > 0) {
      segments.push({ slots: pending, notBeforeMs, notAfterMs: manualMs - gapMs });
      pending = [];
    }
    notBeforeMs = manualMs + gapMs;
  }
  if (pending.length > 0) segments.push({ slots: pending, notBeforeMs });
  return segments;
}

function assertPlannable(slots: BatchSlot[]): void {
   
  // successful empty schedule. An all-manual plan is still a valid NONEMPTY plan: it yields
  // no automatic segment at all, and the geometry layer keeps accepting `count: 0` for a
  // caller that measures a window without placing anything.
  if (slots.length === 0 || slots.length > BATCH_MAX_SLOTS) {
    throw new BatchPlanInputError(`a batch holds 1..${BATCH_MAX_SLOTS} slots, received ${slots.length}`);
  }
  const seen = new Set<string>();
  for (const slot of slots) {
    if (seen.has(slot.slotId)) throw new BatchPlanInputError(`duplicate slot ${slot.slotId}`);
    seen.add(slot.slotId);
    const eligibility = batchEligibility(slot);
    if (!eligibility.eligible) {
      throw new BatchPlanInputError(`slot ${slot.slotId} is not plannable: ${eligibility.reason ?? 'unknown'}`);
    }
  }
}

/** Manual rows of `previous` that still belong to `slots`, in slot order. */
function indexManual(previous: BatchPlanProposal[], slots: BatchSlot[]): Map<string, BatchPlanProposal> {
  const manual = indexProposals(previous.filter((proposal) => proposal.manual));
  const kept = new Map<string, BatchPlanProposal>();
  for (const slot of slots) {
    const proposal = manual.get(slot.slotId);
    if (proposal) kept.set(slot.slotId, { ...proposal, ...identityOf(slot) });
  }
  return kept;
}

function indexProposals(proposals: BatchPlanProposal[]): Map<string, BatchPlanProposal> {
  const indexed = new Map<string, BatchPlanProposal>();
  for (const proposal of proposals) {
    if (indexed.has(proposal.slotId)) throw new BatchPlanInputError(`duplicate proposal for slot ${proposal.slotId}`);
    instantOf(proposal);
    indexed.set(proposal.slotId, proposal);
  }
  return indexed;
}

/**
 * The proposal's identity fields, refreshed from the slot: a saved edit bumps the post's
 * composite revision, and the proposal must describe THAT version while its instant stands.
 */
function identityOf(slot: BatchSlot): Pick<BatchPlanProposal, 'slotId' | 'postId' | 'compositeRevision'> {
  if (!slot.postId || !slot.compositeRevision) {
    throw new BatchPlanInputError(`slot ${slot.slotId} has no bound post revision to plan`);
  }
  return { slotId: slot.slotId, postId: slot.postId, compositeRevision: slot.compositeRevision };
}

function instantOf(proposal: BatchPlanProposal): number {
  const parsed = Date.parse(proposal.proposedAtUtc);
  if (!Number.isFinite(parsed)) {
    throw new BatchPlanInputError(`slot ${proposal.slotId} carries an unparseable instant ${JSON.stringify(proposal.proposedAtUtc)}`);
  }
  return parsed;
}
