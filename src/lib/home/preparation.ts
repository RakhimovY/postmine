import 'server-only';

import { z } from 'zod';
import type { SupabaseClient } from '@supabase/supabase-js';
import { createAdminSupabase } from '@/lib/services/supabase';
import { createAiCreditLedger, requestResultSchema } from '@/lib/ai-credits/ledger';
import { composerModelPayloadFingerprint, type ComposerModelDescriptor, type ComposerModelTelemetry } from '@/lib/composer/one-call';
import { recordComposerProviderCalls, requireComposerRates } from '@/lib/composer/charging';
import { plainRewriteText } from '@/lib/composer-rewrite/prompts';
import { rewriteModelText } from '@/lib/composer-rewrite/service';
import { buildHomeReplyPrompt, generateReplyModelText } from '@/lib/feeds/reply-ai';
import { readReplyAccountHandle, readReplyAiSettings, readStoredQuote, storedQuotes } from '@/lib/feeds/reply-context';
import { weightedLength } from '@/lib/platforms/weighted';
import type { RepliesScope } from '@/lib/replies/store';
import { homeDispatchEvidenceSchema, homeIdSchema, internalPreparationSchema, preparationPresentation,
  type HomeDispatchEvidence, type HomeSourceStepAddress, type InternalCandidate, type InternalPreparation } from './contract';
import { homePreparationKey } from './identity';
import { createHomeInvocationStore, homeRpc, homeScopeArgs, HomeStorageError, reauthorizeHomeScope,
  type HomeOwnedInvocationContext } from './store';
import { assertHomeCandidate, homeChainQuotedIds, homeModelRequest, homePreparationInputs, homeSelfAuthor, homeSlotInputsSchema } from './preparation-prompts';

const hash = z.string().regex(/^[a-f0-9]{64}$/);
const homeInvocationSchema = z.object({ attemptId: homeIdSchema, generation: z.number().int().nonnegative(), invocationToken: homeIdSchema }).strict();
const originalInputsSchema = z.object({ model: homeSlotInputsSchema, homeInvocation: homeInvocationSchema }).strict();
const slotSchema = z.object({ slot: z.union([z.literal(1), z.literal(2), z.literal(3)]),
  revision: z.number().int().nonnegative(), request_id: homeIdSchema, payload_fingerprint: hash,
  original_inputs: originalInputsSchema, dispatch: homeDispatchEvidenceSchema, text: z.string().nullable(),
  request_record_id: homeIdSchema.nullable(), operation_receipt_id: z.string().min(1).nullable(),
  admission_receipt_id: z.string().min(1).nullable() });
const cardSchema = z.object({ id: homeIdSchema, attempt_id: homeIdSchema, target_key: hash,
  claim_id: homeIdSchema, preparation_operation_id: homeIdSchema,
  source: z.enum(['mentions', 'niche', 'own', 'lead']), kind: z.enum(['reply', 'own']), candidate: z.unknown() });
const scopeRowSchema = z.object({ id: homeIdSchema, current_attempt_id: homeIdSchema.nullable() });
const attemptSchema = z.object({ id: homeIdSchema, generation: z.number().int().nonnegative(), invocation_token: homeIdSchema,
  invocation_state: z.enum(['scheduled', 'running', 'complete', 'failed']), composer_project_id: homeIdSchema.nullable() });
const proofSchema = requestResultSchema.extend({
  scopeId: homeIdSchema, cardId: homeIdSchema, workspaceId: homeIdSchema, xAccountId: z.string(),
  homeClaimId: homeIdSchema, homeOperationId: homeIdSchema, slot: z.enum(['reply', 'own_1', 'own_2', 'own_3']),
  slotNumber: z.number().int(), homeInvocation: homeInvocationSchema,
  slotRevision: z.number().int().nonnegative(), requestRecordId: homeIdSchema,
  operationReceiptId: z.string().min(1), admissionReceiptId: z.string().min(1), providerCostPolicyVersion: z.string().min(1),
  storageFingerprint: hash, modelFingerprint: hash, payer: z.literal('postmine'), userDebit: z.literal(0), missionEligible: z.literal(false),
  requestStartId: homeIdSchema.nullable(), dispatchClosed: z.boolean(), neverStartedEvidenceRef: z.string().nullable(),
  failureRetryEvidenceId: z.string().nullable(),
  result: z.object({ requestRecordId: homeIdSchema, text: z.string().min(1), modelFingerprint: hash,
    storageFingerprint: hash, resultRef: z.string().min(1), allowedWeightedLength: z.number().int().positive(),
    weightedLength: z.number().int().positive() }).nullable(),
});
type Slot = z.infer<typeof slotSchema>;
type Proof = z.infer<typeof proofSchema>;
type Owned = { scope: z.infer<typeof scopeRowSchema>; card: z.infer<typeof cardSchema>;
  candidate: InternalCandidate; slots: Slot[]; drafts: { id: string; variant: number }[] };
const slotName = (kind: 'reply' | 'own', slot: number): 'reply' | 'own_1' | 'own_2' | 'own_3' =>
  kind === 'reply' ? 'reply' : slot === 1 ? 'own_1' : slot === 2 ? 'own_2' : 'own_3';

async function readOwned(admin: SupabaseClient, input: { scope: RepliesScope; claimId: string; operationId: string }): Promise<Owned | null> {
  homeScopeArgs(input.scope);
  homeIdSchema.parse(input.claimId); homeIdSchema.parse(input.operationId);
  await reauthorizeHomeScope(admin, input.scope);
  const scopeResult = await admin.from('home_scopes').select('id,current_attempt_id')
    .eq('user_id', input.scope.userId).eq('workspace_id', input.scope.workspaceId).eq('x_account_id', input.scope.xAccountId).maybeSingle();
  if (scopeResult.error) throw new HomeStorageError('preparation-read', 'scope_unavailable');
  if (!scopeResult.data) return null;
  const scope = scopeRowSchema.parse(scopeResult.data);
  const target = await admin.from('home_targets').select('id,attempt_id,target_key,claim_id,preparation_operation_id,source,kind,candidate')
    .eq('scope_id', scope.id).eq('claim_id', input.claimId).eq('preparation_operation_id', input.operationId).maybeSingle();
  if (target.error) throw new HomeStorageError('preparation-read', 'target_unavailable');
  if (!target.data) return null;
  const card = cardSchema.parse(target.data);
  const candidate = card.candidate as InternalCandidate;
  assertHomeCandidate(candidate, input.scope);
  if (candidate.targetKey !== card.target_key || candidate.kind !== card.kind || candidate.source !== card.source) {
    throw new HomeStorageError('preparation-read', 'home_invalid_candidate');
  }
  const rows = await admin.from('home_preparation_slots').select('slot,revision,request_id,payload_fingerprint,original_inputs,dispatch,text,request_record_id,operation_receipt_id,admission_receipt_id')
    .eq('scope_id', scope.id).eq('card_id', card.id).order('slot');
  const refs = await admin.from('home_draft_refs').select('id,variant').eq('scope_id', scope.id).eq('card_id', card.id).order('variant');
  if (rows.error || refs.error) throw new HomeStorageError('preparation-read', 'slots_unavailable');
  const slots = z.array(slotSchema).parse(rows.data);
  const drafts = z.array(z.object({ id: homeIdSchema, variant: z.number().int() })).parse(refs.data);
  const count = card.kind === 'reply' ? 1 : 3;
  if (slots.length !== count || drafts.length !== count || slots.some((slot, index) => slot.slot !== index + 1
    || slot.original_inputs.model.slot !== slot.slot || drafts[index]?.variant !== slot.slot)) {
    throw new HomeStorageError('preparation-read', 'home_invalid_slots');
  }
  return { scope, card, candidate, slots, drafts };
}

async function readProof(admin: SupabaseClient, scope: RepliesScope, owned: Owned, slot: Slot): Promise<Proof | null> {
  if (!slot.request_record_id) {
    if (slot.admission_receipt_id || slot.operation_receipt_id || slot.dispatch.state !== 'not_dispatched' || slot.text !== null) {
      throw new HomeStorageError('preparation-read', 'home_invalid_binding');
    }
    return null;
  }
  let raw = await homeRpc<unknown>(admin, 'billing_read_sponsored_request', {
    p_user: scope.userId, p_request_record_id: slot.request_record_id });
  if (raw === null) throw new HomeStorageError('preparation-read', 'sponsored_proof_unavailable');
  let proof = proofSchema.parse(raw);
  if (proof.resultRef !== null) {
    raw = await homeRpc<unknown>(admin, 'billing_read_sponsored_request', {
      p_user: scope.userId, p_request_record_id: slot.request_record_id, p_result_ref: proof.resultRef });
    proof = proofSchema.parse(raw);
  }
  const sponsor = proof.sponsor;
  const original = slot.original_inputs.homeInvocation;
  if (!sponsor || proof.scopeId !== owned.scope.id || proof.cardId !== owned.card.id
    || proof.workspaceId !== scope.workspaceId || proof.xAccountId !== scope.xAccountId
    || proof.homeClaimId !== owned.card.claim_id || proof.homeOperationId !== owned.card.preparation_operation_id
    || proof.slot !== slotName(owned.card.kind, slot.slot) || proof.slotNumber !== slot.slot
    || proof.requestId !== slot.request_id || proof.requestRecordId !== slot.request_record_id
    || proof.storageFingerprint !== slot.payload_fingerprint || proof.admissionReceiptId !== slot.admission_receipt_id
    || proof.operationReceiptId !== slot.operation_receipt_id || proof.homeInvocation.attemptId !== original.attemptId
    || proof.homeInvocation.generation !== original.generation || proof.homeInvocation.invocationToken !== original.invocationToken
    || sponsor.requestRecordId !== proof.requestRecordId || sponsor.admissionReceiptId !== proof.admissionReceiptId
    || sponsor.operationReceiptId !== proof.operationReceiptId || sponsor.modelFingerprint !== proof.modelFingerprint
    || sponsor.storageFingerprint !== proof.storageFingerprint || sponsor.slotRevision !== proof.slotRevision) {
    throw new HomeStorageError('preparation-read', 'home_invalid_binding');
  }
  return proof;
}

async function authorityEnded(admin: SupabaseClient, scope: RepliesScope, owned: Owned, proof: Proof): Promise<boolean> {
  const read = async () => {
    const current = await admin.from('home_scopes').select('current_attempt_id').eq('id', owned.scope.id).eq('user_id', scope.userId).single();
    const original = await admin.from('home_attempts').select('id,generation,invocation_token,invocation_state,composer_project_id')
      .eq('scope_id', owned.scope.id).eq('id', proof.homeInvocation.attemptId).single();
    if (current.error || original.error) throw new HomeStorageError('preparation-read', 'authority_unavailable');
    const attempt = attemptSchema.parse(original.data);
    return { current: current.data.current_attempt_id, attempt };
  };
  const lost = (value: { current: string | null; attempt: z.infer<typeof attemptSchema> }) => value.current !== proof.homeInvocation.attemptId
    || value.attempt.generation !== proof.homeInvocation.generation
    || value.attempt.invocation_token !== proof.homeInvocation.invocationToken
    || !['scheduled', 'running'].includes(value.attempt.invocation_state);
  const before = await read();
  if (lost(before)) return true;
  // Only the still-current ORIGINAL attempt can be expired. RPC uses its DB clock; false is not proof.
  try { await homeRpc(admin, 'home_expire_invocation', { ...homeScopeArgs(scope), p_attempt: proof.homeInvocation.attemptId }); }
  catch { /* A race/lost acknowledgement is resolved from protected rows, never local time. */ }
  return lost(await read());
}

async function readPreparation(admin: SupabaseClient, input: { scope: RepliesScope; claimId: string; operationId: string }, recover: boolean): Promise<InternalPreparation | null> {
  const owned = await readOwned(admin, input);
  if (!owned) return null;
  const proofs: (Proof | null)[] = [];
  const ended: boolean[] = [];
  for (const slot of owned.slots) {
    const proof = await readProof(admin, input.scope, owned, slot);
    proofs.push(proof);
    ended.push(proof && !proof.dispatchClosed && proof.resultRef === null
      ? await authorityEnded(admin, input.scope, owned, proof) : false);
  }
  const funded = proofs.find((proof): proof is Proof => proof !== null);
  if (!funded) return null; // preparation_storage is never financial permission or a sponsored receipt.
  if (recover) {
    const unresolved = owned.slots.find((_, index) => ended[index]);
    if (unresolved) {
      try {
        await homeRpc(admin, 'home_reconcile_preparation', { ...homeScopeArgs(input.scope),
          p_claim: input.claimId, p_operation: input.operationId, p_expected_revision: unresolved.revision });
      } catch { /* ALL typed/transport errors remain unresolved, including mixed revision/idempotency conflicts. */ }
      // Recovery acknowledgment, even success, is not terminal proof. Reread SAME operation once.
      return readPreparation(admin, input, false);
    }
  }
  const results = owned.slots.map((slot, index) => {
    const proof = proofs[index];
    let dispatch: HomeDispatchEvidence = slot.dispatch;
    let text: string | null = null;
    if (proof) {
      if (proof.status === 'finalized' && proof.resultRef !== null && slot.dispatch.state === 'succeeded') {
        const artifact = proof.result;
        if (!artifact || !proof.requestStartId || artifact.requestRecordId !== proof.requestRecordId
          || artifact.resultRef !== proof.resultRef || artifact.storageFingerprint !== proof.storageFingerprint
          || artifact.modelFingerprint !== proof.modelFingerprint || artifact.text !== slot.text
          || artifact.weightedLength > artifact.allowedWeightedLength
          || weightedLength('x', artifact.text) !== artifact.weightedLength) throw new HomeStorageError('preparation-read', 'home_invalid_result');
        text = artifact.text;
      } else if (slot.dispatch.state === 'dispatched_failed' && proof.dispatchClosed && proof.status === 'released'
        && proof.failureRetryEvidenceId === slot.dispatch.failureRetryEvidenceId && proof.failureRetryEvidenceId !== null) {
        // Authentic Core result rejection / never-started terminal, not a provider failure invented by Home.
      } else {
        dispatch = { state: 'unknown', requestId: proof.requestId, admissionReceiptId: proof.admissionReceiptId,
          outcome: ended[index] ? 'expired_lease' : 'running' };
      }
      if (slot.dispatch.state !== 'not_dispatched' && (slot.dispatch.requestId !== proof.requestId
        || slot.dispatch.admissionReceiptId !== proof.admissionReceiptId)) throw new HomeStorageError('preparation-read', 'home_invalid_binding');
    }
    return { draftRefId: owned.drafts[index]!.id, dispatch, text };
  });
  const candidate = owned.candidate;
  if (!candidate.context) throw new HomeStorageError('preparation-read', 'home_context_unavailable');
  const base = { claimId: input.claimId, operationId: input.operationId, targetKey: candidate.targetKey,
    contentRevision: candidate.contentRevision, contextFingerprint: candidate.context.fingerprint,
    preparationKey: homePreparationKey(candidate.targetKey, candidate.contentRevision, candidate.context.fingerprint, candidate.kind),
    admissionReceiptId: funded.admissionReceiptId, payer: funded.payer, userDebit: funded.userDebit,
    status: preparationPresentation(results) };
  return internalPreparationSchema.parse(candidate.kind === 'reply'
    ? { ...base, kind: 'reply', source: candidate.source, result: results[0] }
    : { ...base, kind: 'own', source: 'own', variants: [
      { position: 1, mode: 'continuation', result: results[0] },
      { position: 2, mode: 'continuation', result: results[1] },
      { position: 3, mode: 'paraphrase', result: results[2] },
    ] });
}

/** Free original-binding evidence projection. No wire permission, slot reset or Home financial writer. */
export async function readHomePreparation(input: { scope: RepliesScope; claimId: string; operationId: string }): Promise<InternalPreparation | null> {
  return readPreparation(createAdminSupabase(), input, true);
}

/** Real lifetime claim -> shared preflight -> Core sponsor/start -> router -> accounting -> atomic acceptance. */
export async function prepareHomeCandidate(input: {
  invocation: HomeOwnedInvocationContext; address: HomeSourceStepAddress; candidate: InternalCandidate;
}): Promise<InternalPreparation | null> {
  const admin = createAdminSupabase();
  const scope = input.invocation.scope;
  assertHomeCandidate(input.candidate, scope);
  if (input.address.source !== input.candidate.source) throw new HomeStorageError('preparation', 'home_invalid_candidate');
  await reauthorizeHomeScope(admin, scope);
  const homeInvocation = homeInvocationSchema.parse({ attemptId: input.invocation.attemptId,
    generation: input.invocation.generation, invocationToken: input.invocation.invocationToken });
  const settings = await readReplyAiSettings(admin, scope.workspaceId);
  const proposal = homePreparationInputs(input.candidate, settings);
  const claimed = await createHomeInvocationStore(input.invocation, admin).claimPreparationStorage({ address: input.address,
    candidate: input.candidate, slots: proposal.map((model) => ({ slot: model.slot, inputs: { model, homeInvocation } })) });
  const claim = z.object({ disposition: z.enum(['claimed', 'joined']), card: cardSchema, slots: z.array(slotSchema) }).parse(claimed);
  const identity = { scope, claimId: claim.card.claim_id, operationId: claim.card.preparation_operation_id };
  if (claim.disposition !== 'claimed') return readPreparation(admin, identity, true);
  const owned = await readOwned(admin, identity);
  if (!owned) throw new HomeStorageError('preparation', 'home_not_found');
  const candidate = owned.candidate;
  const attempt = await admin.from('home_attempts').select('composer_project_id').eq('scope_id', owned.scope.id).eq('id', claim.card.attempt_id).single();
  if (attempt.error) throw new HomeStorageError('preparation', 'authority_unavailable');
  if (!candidate.context || candidate.context.scope.projectId !== attempt.data.composer_project_id) return null;
  const project = await admin.from('projects').select('id').eq('id', candidate.context.scope.projectId)
    .eq('workspace_id', scope.workspaceId).maybeSingle();
  if (project.error) throw new HomeStorageError('preparation', 'context_unavailable');
  if (!project.data) return null;
  const ledger = createAiCreditLedger(admin);
  const owner = { accountId: scope.userId };
  for (const slot of owned.slots) {
    // Each slot is independent. A lost original authority is fenced atomically at Core admit/start.
    if (slot.dispatch.state !== 'not_dispatched' || slot.request_record_id !== null) continue;
    const model = slot.original_inputs.model;
    const original = slot.original_inputs.homeInvocation;
    const telemetries: ComposerModelTelemetry[] = [];
    let modelFingerprint: string | null = null;
    let started = false;
    let descriptor: ComposerModelDescriptor | null = null;
    let text: string | null = null;
    const beforeRequest = async (actual: ComposerModelDescriptor): Promise<void> => {
      if (descriptor !== null) throw new Error('home_duplicate_boundary');
      descriptor = actual;
      ceiling = actual.allowedWeightedLength;
      modelFingerprint = composerModelPayloadFingerprint(actual);
      const admission = await ledger.admitSponsoredAi(owner, { requestId: slot.request_id,
        homeClaimId: identity.claimId, homeOperationId: identity.operationId, slot: slotName(candidate.kind, slot.slot),
        slotRevision: slot.revision, storageFingerprint: slot.payload_fingerprint, modelFingerprint, homeInvocation: original });
      if (!admission.ok || admission.value.disposition !== 'admitted') throw new Error('home_sponsor_refused');
      for (const provider of [actual.primary, actual.fallback]) {
        await requireComposerRates({ accountId: scope.userId, requestId: slot.request_id, provider: provider.provider, model: provider.model });
      }
      const start = await ledger.startSponsoredAi(owner, { requestId: slot.request_id, homeInvocation: original,
        slotRevision: admission.value.slotRevision, storageFingerprint: slot.payload_fingerprint, modelFingerprint,
        admissionReceiptId: admission.value.admissionReceiptId });
      if (!start.ok || !start.value.started) throw new Error('home_start_refused');
      started = true; // Only this fresh acknowledged start permits return to the shared router.
    };
    let ceiling = 0;
    try {
       
      const quoted = candidate.source === 'mentions' ? await readStoredQuote(admin, scope, candidate.canonical.quotedPostId ?? null) : null;
       
      const chainQuotes = await storedQuotes(admin, scope, homeChainQuotedIds(candidate));
      const request = homeModelRequest(candidate, model, quoted, chainQuotes);
      ceiling = request.allowedWeightedLength;
      const shared = { context: request.context, beforeRequest, onTelemetry: (telemetry: ComposerModelTelemetry) => { telemetries.push(telemetry); },
        modelProvenance: { targetRevision: candidate.contentRevision, contextFingerprint: candidate.context!.fingerprint,
          directive: model.directive, mode: model.mode, slot: slotName(candidate.kind, slot.slot) } };
      const raw = request.reply
        ? await generateReplyModelText({ ...shared, feature: 'home_prepare', prompt: buildHomeReplyPrompt(request.reply), tone: request.reply.tone,
          thoughts: request.reply.thoughts ?? '', settings: model.settings, self: homeSelfAuthor(candidate, await readReplyAccountHandle(admin, scope)), retry: false, pitch: request.pitch })
        : await rewriteModelText({ ...shared, text: request.text!, selection: null, directive: model.directive,
          directiveSuffix: request.directiveSuffix, allowedWeightedLength: ceiling,
          spend: { feature: 'home_prepare', userId: scope.userId, workspaceId: scope.workspaceId } });
      const normalized = plainRewriteText(raw);
      if (normalized && weightedLength('x', normalized) <= ceiling) text = normalized;
    } catch { /* No synthetic failure terminal. Preserve binding/start and account for every actual attempt below. */ }
    if (started && modelFingerprint !== null) {
      const contributing = text === null ? -1 : telemetries.findLastIndex((telemetry) => telemetry.googleAiCalls > 0 && telemetry.terminalReason === 'completed');
      try {
        await recordComposerProviderCalls({ accountId: scope.userId, requestId: slot.request_id, attempt: 1,
          telemetries, contributingTelemetryIndex: contributing < 0 ? null : contributing, modelFingerprint });
        const usage = contributing < 0 ? null : telemetries[contributing];
        const counts = usage ? [usage.inputTokens, usage.outputTokens] : [];
        const optional = usage ? [usage.reasoningTokens, usage.cachedTokens, usage.totalTokens] : [];
        if (text !== null && counts.length === 2 && counts.every((count) => count !== null && Number.isSafeInteger(count) && count >= 0)
          && optional.every((count) => count === null || (Number.isSafeInteger(count) && count >= 0))) {
          // Core detects normalized sibling duplicates and may durably reject before its SDK schema throws.
          await ledger.commitAiText(owner, { requestId: slot.request_id, text, allowedWeightedLength: ceiling,
            payloadFingerprint: null, storageFingerprint: slot.payload_fingerprint, modelFingerprint });
        }
      } catch { /* Accounting/commit/schema/transport uncertainty is isolated to this slot. */ }
    }
    // Actual Core/Home evidence, not a swallowed telemetry callback or process-local failure, classifies the slot.
    try { await readPreparation(admin, identity, true); }
    catch { /* A failed reread supplies no evidence and must not suppress eligible siblings. */ }
  }
  return readPreparation(admin, identity, true);
}
