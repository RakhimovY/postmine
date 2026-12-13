import 'server-only';

import { z } from 'zod';
import { requestResultSchema } from '@/lib/ai-credits/ledger';
import { weightedLength } from '@/lib/platforms/weighted';
import type { AuthorRow, RepliesScope } from '@/lib/replies/store';
import {
  homeAttemptPending, homeIdSchema, homeDispatchEvidenceSchema, homeViewSchema, internalBatchMetadataSchema, safeHomeImageUrl,
  internalPreparationSchema, internalSourceStepSchema, preparationPresentation, projectHomeCard,
  type HomeDispatchEvidence, type HomeView, type InternalCandidate, type InternalPreparation,
} from './contract';
import { homePreparationKey } from './identity';
import { assertHomeCandidate, homeSlotInputsSchema } from './preparation-prompts';
import { HomeStorageError } from './store';

const instant = z.iso.datetime({ offset: true }).transform((value) => new Date(value).toISOString());
const hash = z.string().regex(/^[a-f0-9]{64}$/);
const invocation = z.object({ attemptId: homeIdSchema, generation: z.number().int().nonnegative(), invocationToken: homeIdSchema }).strict();
const proofSchema = requestResultSchema.extend({
  scopeId: homeIdSchema, cardId: homeIdSchema, workspaceId: homeIdSchema, xAccountId: z.string(),
  homeClaimId: homeIdSchema, homeOperationId: homeIdSchema, slot: z.enum(['reply', 'own_1', 'own_2', 'own_3']),
  slotNumber: z.number().int(), homeInvocation: invocation, slotRevision: z.number().int().nonnegative(),
  requestRecordId: homeIdSchema, operationReceiptId: z.string().min(1), admissionReceiptId: z.string().min(1),
  storageFingerprint: hash, modelFingerprint: hash, payer: z.literal('postmine'), userDebit: z.literal(0), missionEligible: z.literal(false),
  requestStartId: homeIdSchema.nullable(), dispatchClosed: z.boolean(), failureRetryEvidenceId: z.string().nullable(),
  result: z.object({ requestRecordId: homeIdSchema, text: z.string().min(1), modelFingerprint: hash, storageFingerprint: hash,
    resultRef: z.string().min(1), weightedLength: z.number().int().positive(), allowedWeightedLength: z.number().int().positive() }).nullable(),
});
const slotSchema = z.object({ slot: z.union([z.literal(1), z.literal(2), z.literal(3)]), revision: z.number().int().nonnegative(),
  requestId: homeIdSchema, storageFingerprint: hash, originalInputs: z.unknown(), dispatch: homeDispatchEvidenceSchema,
  text: z.string().nullable(), requestRecordId: homeIdSchema.nullable(), operationReceiptId: z.string().nullable(), admissionReceiptId: z.string().nullable(),
  ended: z.boolean(), bindingValid: z.boolean(), accepted: z.boolean(), failed: z.boolean(), proof: proofSchema.nullable() });
const draftSchema = z.object({ id: homeIdSchema, variant: z.union([z.literal(1), z.literal(2), z.literal(3)]),
  revision: z.number().int().nonnegative(), text: z.string(), native_request_id: homeIdSchema.nullable(),
  composer_project_id: homeIdSchema.nullable(), bound_post_id: homeIdSchema.nullable() });
const targetSchema = z.object({ id: homeIdSchema, attempt_id: homeIdSchema, target_key: hash, claim_id: homeIdSchema,
  preparation_operation_id: homeIdSchema, source: z.enum(['own', 'mentions', 'niche', 'lead']), kind: z.enum(['own', 'reply']),
  revision: z.number().int().nonnegative(), reservation_ordinal: z.number().int().nonnegative(), capacity_active: z.boolean(),
  candidate: z.unknown(), position: z.number().int().nonnegative().nullable(), first_shown_at: instant.nullable(),
  handled_at: instant.nullable(), handled_reason: z.enum(['dismissed', 'replied', 'draft_saved', 'expired']).nullable(),
  slots: z.array(slotSchema), drafts: z.array(draftSchema),
  answered: z.boolean(), sendReady: z.boolean(),
  native: z.object({ requestId: homeIdSchema, status: z.enum(['sent', 'pending', 'unknown', 'unavailable']) }).nullable(),
});
const sourceSchema = z.object({ id: homeIdSchema, source: z.enum(['own', 'mentions', 'niche', 'lead']), revision: z.number().int().nonnegative(),
  step: internalSourceStepSchema, checkpoint: z.unknown().nullable(), discovery: z.unknown().nullable() });
export const homeSnapshotSchema = z.object({ dbNow: instant,
  scope: z.object({ id: homeIdSchema, user_id: homeIdSchema, workspace_id: homeIdSchema, x_account_id: z.string(),
    greatest_local_day: z.iso.date(), current_attempt_id: homeIdSchema }),
  attempt: z.object({ id: homeIdSchema, revision: z.number().int().nonnegative(), local_day: z.iso.date(), time_zone: z.string(),
    zone_source: z.enum(['queue', 'browser_hint']), opened_at: instant, ends_at: instant, expires_at: instant,
    generation: z.number().int().nonnegative(), invocation_token: homeIdSchema, composer_project_id: homeIdSchema.nullable(),
    invocation_state: z.enum(['scheduled', 'running', 'complete', 'failed']), admitted_work: z.array(z.unknown()) }),
  participation: z.array(z.object({ card_id: homeIdSchema, ordinal: z.number().int().nonnegative() })),
  targets: z.array(targetSchema), sources: z.array(sourceSchema),
});
export type HomeSnapshot = z.infer<typeof homeSnapshotSchema>;
export type HomeSnapshotTarget = HomeSnapshot['targets'][number];

export function parseHomeSnapshot(raw: unknown, scope: RepliesScope): HomeSnapshot | null {
  if (raw === null) return null;
  const snapshot = homeSnapshotSchema.parse(raw);
  if (snapshot.scope.user_id !== scope.userId || snapshot.scope.workspace_id !== scope.workspaceId
    || snapshot.scope.x_account_id !== scope.xAccountId || snapshot.scope.current_attempt_id !== snapshot.attempt.id) {
    throw new HomeStorageError('projection', 'home_not_found');
  }
  return snapshot;
}

/** Only authentic ORIGINAL Core result/binding rows can become prepared public text. */
export function projectOriginalHomePreparation(snapshot: HomeSnapshot, target: HomeSnapshotTarget): InternalPreparation | null {
  const scope = { userId: snapshot.scope.user_id, workspaceId: snapshot.scope.workspace_id, xAccountId: snapshot.scope.x_account_id };
  const candidate = target.candidate as InternalCandidate;
  assertHomeCandidate(candidate, scope);
  if (candidate.targetKey !== target.target_key || candidate.kind !== target.kind || candidate.source !== target.source) {
    throw new HomeStorageError('projection', 'home_invalid_candidate');
  }
  const count = candidate.kind === 'own' ? 3 : 1;
  if (target.slots.length !== count || target.drafts.length !== count || target.slots.some((slot, index) =>
    slot.slot !== index + 1 || target.drafts[index]?.variant !== slot.slot)) throw new HomeStorageError('projection', 'home_invalid_slots');
  const funded = target.slots.find((slot) => slot.bindingValid && slot.proof !== null)?.proof;
  if (!funded) return null;
  if (!candidate.context) throw new HomeStorageError('projection', 'home_context_unavailable');
  const results = target.slots.map((slot, index) => {
    let dispatch: HomeDispatchEvidence = slot.dispatch;
    let text: string | null = null;
    const proof = slot.proof;
    if (slot.requestRecordId !== null && (!slot.bindingValid || !proof)) throw new HomeStorageError('projection', 'home_invalid_binding');
    if (proof) {
      const original = z.object({ model: homeSlotInputsSchema, homeInvocation: invocation }).strict().parse(slot.originalInputs);
      const sponsor = proof.sponsor;
      const slotName = candidate.kind === 'reply' ? 'reply' : `own_${slot.slot}`;
      if (!sponsor || proof.scopeId !== snapshot.scope.id || proof.cardId !== target.id || proof.workspaceId !== scope.workspaceId
        || proof.xAccountId !== scope.xAccountId || proof.homeClaimId !== target.claim_id || proof.homeOperationId !== target.preparation_operation_id
        || proof.slot !== slotName || proof.slotNumber !== slot.slot || original.model.slot !== slot.slot
        || proof.requestId !== slot.requestId || proof.requestRecordId !== slot.requestRecordId || proof.storageFingerprint !== slot.storageFingerprint
        || proof.operationReceiptId !== slot.operationReceiptId || proof.admissionReceiptId !== slot.admissionReceiptId
        || proof.homeInvocation.attemptId !== original.homeInvocation.attemptId || proof.homeInvocation.generation !== original.homeInvocation.generation
        || proof.homeInvocation.invocationToken !== original.homeInvocation.invocationToken
        || sponsor.requestRecordId !== proof.requestRecordId || sponsor.admissionReceiptId !== proof.admissionReceiptId
        || sponsor.operationReceiptId !== proof.operationReceiptId || sponsor.storageFingerprint !== proof.storageFingerprint
        || sponsor.modelFingerprint !== proof.modelFingerprint || sponsor.slotRevision !== proof.slotRevision) {
        throw new HomeStorageError('projection', 'home_invalid_binding');
      }
      if (slot.accepted) {
        const result = proof.result;
        if (proof.status !== 'finalized' || !proof.requestStartId || slot.dispatch.state !== 'succeeded' || !result
          || result.requestRecordId !== proof.requestRecordId || result.resultRef !== proof.resultRef || result.text !== slot.text
          || result.storageFingerprint !== proof.storageFingerprint || result.modelFingerprint !== proof.modelFingerprint
          || result.weightedLength > result.allowedWeightedLength || weightedLength('x', result.text) !== result.weightedLength) {
          throw new HomeStorageError('projection', 'home_invalid_result');
        }
        text = result.text;
      } else if (!(slot.failed && slot.dispatch.state === 'dispatched_failed' && proof.status === 'released'
        && proof.dispatchClosed && proof.failureRetryEvidenceId !== null && proof.failureRetryEvidenceId === slot.dispatch.failureRetryEvidenceId)) {
        dispatch = { state: 'unknown', requestId: proof.requestId, admissionReceiptId: proof.admissionReceiptId,
          outcome: slot.ended || proof.dispatchClosed ? 'expired_lease' : 'running' };
      }
    } else if (slot.dispatch.state !== 'not_dispatched' || slot.text !== null || slot.admissionReceiptId !== null || slot.operationReceiptId !== null) {
      throw new HomeStorageError('projection', 'home_invalid_binding');
    }
    return { draftRefId: target.drafts[index]!.id, dispatch, text };
  });
  const base = { claimId: target.claim_id, operationId: target.preparation_operation_id, targetKey: candidate.targetKey,
    contentRevision: candidate.contentRevision, contextFingerprint: candidate.context.fingerprint,
    preparationKey: homePreparationKey(candidate.targetKey, candidate.contentRevision, candidate.context.fingerprint, candidate.kind),
    admissionReceiptId: funded.admissionReceiptId, payer: funded.payer, userDebit: funded.userDebit, status: preparationPresentation(results) };
  return internalPreparationSchema.parse(candidate.kind === 'reply'
    ? { ...base, kind: 'reply', source: candidate.source, result: results[0] }
    : { ...base, kind: 'own', source: 'own', variants: [
      { position: 1, mode: 'continuation', result: results[0] }, { position: 2, mode: 'continuation', result: results[1] },
      { position: 3, mode: 'paraphrase', result: results[2] },
    ] });
}

/** Database clock changes presentation only. GET never expires/reconciles the persisted owner. */
export function projectHomeSnapshot(snapshot: HomeSnapshot | null, readiness: HomeView['readiness'] = 'available'): HomeView {
  if (!snapshot) return homeViewSchema.parse({ attempt: null, readiness, cards: [], sources: [] });
  const { attempt, targets } = snapshot;
  const live = ['scheduled', 'running'].includes(attempt.invocation_state) && attempt.expires_at > snapshot.dbNow;
  const sourceSteps = snapshot.sources.map(({ step }) => {
    if (!live && step.dispatch.state === 'unknown' && step.dispatch.outcome === 'running') {
      return internalSourceStepSchema.parse({ ...step, status: 'failed_unreconciled', retryable: false, pauseReason: null,
        dispatch: { ...step.dispatch, outcome: 'expired_lease' } });
    }
    if (!live && step.dispatch.state === 'not_dispatched' && step.status === 'pending') {
      // Readonly GET cannot distinguish an unfunded retry from a reservation committed
      // before its before-wire ACK: both retain this ND/pending checkpoint. Do not infer
      // zero usage from it. Existing ENTRY/progress/Retry reconciliation restores a
      // proven unreserved origin; funded uncertainty stays nonretryable.
      return internalSourceStepSchema.parse({ ...step, status: 'unavailable', retryable: false, pauseReason: null });
    }
    return step;
  });
  const cards = targets.filter((target) => target.position !== null && target.handled_at === null).map((target) => {
    const preparation = projectOriginalHomePreparation(snapshot, target);
    if (!preparation || target.first_shown_at === null || target.position === null) throw new HomeStorageError('projection', 'home_proof_unavailable');
    return projectHomeCard({ candidate: target.candidate as InternalCandidate, preparation, cardId: target.id, revision: target.revision,
      position: target.position, firstShownAt: target.first_shown_at, status: 'active', send: target.native
        ? target.native.status === 'sent' ? { status: 'already_answered' }
          : target.native.status === 'pending' || target.native.status === 'unknown'
            ? { status: target.native.status, nativeReplyRequestId: target.native.requestId } : { status: 'unavailable' }
         
        : target.answered ? { status: 'already_answered' } : target.sendReady ? { status: 'ready' }
          : ['niche', 'lead'].includes((target.candidate as InternalCandidate).source) ? { status: 'intent_only' } : { status: 'unavailable' } });
  }).sort((a, b) => a.position - b.position);
  const members = snapshot.participation.map((member) => {
    const target = targets.find((row) => row.id === member.card_id);
    if (!target) throw new HomeStorageError('projection', 'home_participation_unavailable');
    return { target, ordinal: member.ordinal };
  });
  const handledCount = members.filter(({ target }) => target.handled_at !== null).length;
  const allHandled = members.length > 0 && handledCount === members.length && !live;
  const failed = (!live && attempt.invocation_state === 'failed') || sourceSteps.some((step) => ['error', 'failed_unreconciled', 'unavailable'].includes(step.status))
    || targets.some((target) => target.slots.some((slot) => slot.failed || (slot.proof !== null && slot.ended && !slot.accepted)));
  const ready = cards.some((card) => card.preparation.status === 'ready' || card.preparation.status === 'partial');
  const status = live ? (ready ? 'partial' : 'preparing') : failed ? (ready ? 'partial' : 'failed')
    : members.length > 0 ? 'ready' : live ? 'preparing' : 'empty';
  internalBatchMetadataSchema.parse({ scope: { userId: snapshot.scope.user_id, workspaceId: snapshot.scope.workspace_id, xAccountId: snapshot.scope.x_account_id },
    attemptId: attempt.id, revision: attempt.revision, localDay: attempt.local_day, greatestAdmittedLocalDay: snapshot.scope.greatest_local_day,
    timeZone: attempt.time_zone, zoneSource: attempt.zone_source, openedAt: attempt.opened_at, endsAt: attempt.ends_at,
    status, allHandled, handledCount, sourceSteps, admissions: members.filter(({ target }) => target.handled_at === null
      && (target.position !== null || (target.attempt_id === attempt.id && target.capacity_active))).map(({ target, ordinal }) => ({
      cardId: target.id, targetKey: target.target_key, kind: target.kind, claimId: target.claim_id, reservationOrdinal: ordinal,
      position: target.position, firstShownAt: target.first_shown_at, state: target.position === null ? 'reserved' : 'visible',
    })).sort((a, b) => (a.position ?? Number.MAX_SAFE_INTEGER) - (b.position ?? Number.MAX_SAFE_INTEGER)) });
   
  const pending = homeAttemptPending({ live, sourceSteps, expectedSources: 4,
    reserved: targets.some((target) => target.position === null && target.handled_at === null && target.attempt_id === attempt.id && target.capacity_active) });
   
  const today = attempt.ends_at > snapshot.dbNow;
  return homeViewSchema.parse({ attempt: { attemptId: attempt.id, status, handledCount, allHandled, pending }, readiness, cards,
    sources: sourceSteps.map((step) => ({ source: step.source, status: step.status, retryable: today && step.retryable })) });
}

/** Current scoped stored identities win; only an absent row permits the usable candidate fallback. */
export function withHomeIdentities(view: HomeView, authors: ReadonlyMap<string, Pick<AuthorRow, 'identity_state' | 'name' | 'username' | 'avatar_url' | 'followers_count' | 'verified'>>): HomeView {
  return { ...view, cards: view.cards.flatMap((card) => {
    const row = card.post.author.id ? authors.get(card.post.author.id) : undefined;
    if (row && row.identity_state !== 'loaded') return [];
    const author = row
      ? { id: card.post.author.id, name: row.name, handle: row.username, avatarUrl: safeHomeImageUrl(row.avatar_url),
        verified: row.verified ?? undefined, followers: row.followers_count ?? undefined } : card.post.author;
    return author.name || author.handle ? [{ ...card, post: { ...card.post, author } }] : [];
  }) };
}
