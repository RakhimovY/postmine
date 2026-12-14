import 'server-only';




import { isSelfHostOriginPair } from '@/lib/csp';
import { generalAiReady } from '@/lib/selfhost-jobs';
import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { readAiAdmissionContext } from '@/lib/ai-credits/entitlements';
import type { AiAdmissionContext } from '@/lib/ai-credits/entitlements';
import { quoteAiAction } from '@/lib/ai-credits/quote';
import { recordModelAttemptMetric, withModelAttemptMetric } from '@/lib/metrics/model-attempt-metric';
import { createAiCreditLedger } from '@/lib/ai-credits/ledger';
import { recordComposerProviderCalls, releaseComposerReservation, reserveComposerGeneration } from '@/lib/composer/charging';
import type { ComposerCreditFailureReason } from '@/lib/composer/charging';
import { COMPOSER_GENERATION_LEASE_MS } from '@/lib/composer/quota';
import { composerModelContract, composerModelPayloadFingerprint, streamComposerModel } from '@/lib/composer/one-call';
import type { ComposerModelTelemetry, ComposerModelDescriptor, ComposerModelProvenance } from '@/lib/composer/one-call';
import type { SpendAttribution } from '@/lib/spend/features';
import { X_LIMIT_PREMIUM } from '@/lib/platforms/types';
import { weightedLength } from '@/lib/platforms/weighted';
import { createAdminSupabase } from '@/lib/services/supabase';
import { logEvent, logWarn } from '@/lib/log';
import { buildRewritePrompt, plainRewriteText, promptContextFor, REWRITE_INSTRUCTIONS, rewriteQuoteScope } from './prompts';
import type { RewriteAction } from './prompts';
import { readAiContext, resolveRequestAiContextScope } from '@/lib/ai-context/context';
import type { AiContext, AiContextProjection } from '@/lib/ai-context/types';
import { pitchBlock } from '@/lib/ai-context/pitch';

const REWRITE_CONTRACT = composerModelContract({ schema: z.object({ text: z.string() }) });

export type RewriteOutcome =
  | { ok: true; text: string }
  | { ok: false; error: 'insufficient_credits'; tier: AiAdmissionContext['tier']; resetAt: string | null; cta: 'wait' | 'upgrade' }
  | { ok: false; error: 'rewrite_unavailable' | 'scope_reduction_required' | 'no_product' };

const unavailable = { ok: false, error: 'rewrite_unavailable' } as const;
/** Shared rewrite engine; callers own admission, output acceptance and settlement. */
export async function rewriteModelText(input: {
  text: string;
  selection: { start: number; end: number } | null;
  directive: string;
  directiveSuffix?: string;
  /** The author's in-the-moment instruction, rendered as its own block last in the prompt (never fenced). */
  instruction?: string | null;
  context?: AiContextProjection;
  allowedWeightedLength: number;
  onTelemetry: (telemetry: ComposerModelTelemetry) => void;
  beforeRequest?: (descriptor: ComposerModelDescriptor) => Promise<void>;
  modelProvenance?: ComposerModelProvenance;
  spend: SpendAttribution;
}): Promise<string> {
  const prompt = [input.context?.promptFragment, buildRewritePrompt(input)].filter(Boolean).join('\n');
  const output = await streamComposerModel({
    spend: input.spend,
    instructions: input.directiveSuffix
      ? `${REWRITE_INSTRUCTIONS}\n${input.directiveSuffix}`
      : REWRITE_INSTRUCTIONS,
    prompt,
    allowedWeightedLength: input.allowedWeightedLength,
    contract: REWRITE_CONTRACT,
    onTelemetry: withModelAttemptMetric(input.onTelemetry, (telemetry) => recordModelAttemptMetric({
      workspaceId: input.spend.workspaceId, platform: input.spend.feature,
      logPrefix: input.spend.feature === 'composer_rewrite' ? '[composer-chat]' : '[reply-ai]', promptChars: prompt.length, attempt: 1, telemetry,
    })),
    ...(input.beforeRequest ? { beforeRequest: input.beforeRequest } : {}),
    ...(input.modelProvenance ? { modelProvenance: input.modelProvenance } : {}),
  });
  return plainRewriteText(output.text);
}


export async function rewriteComposerText(input: {
  userId: string;
  text: string;
  selection: { start: number; end: number } | null;
  action: RewriteAction | null;
  directive: string;
  /** The author's free-text instruction (Improve "Describe your change"); null for a preset action. */
  instruction?: string | null;
  /** Optional output gate, run before the credit commit: a string is the accepted (possibly normalized) text, null refuses the attempt. */
  finalize?: (text: string) => string | null;
}): Promise<RewriteOutcome> {
  const requestId = randomUUID();
  const trace = { requestId, selection: input.selection !== null };
  const admin = createAdminSupabase();

  if (!generalAiReady()) return unavailable;
  const local = isSelfHostOriginPair();
  let entitlement: AiAdmissionContext | null;
  try {
    entitlement = local ? null : await readAiAdmissionContext(admin, { accountId: input.userId });
  } catch {
    logWarn('composer-chat', 'rewrite_refused', { ...trace, stage: 'entitlement' });
    return unavailable;
  }
  let context: AiContext;
  try {
    context = await readAiContext(await resolveRequestAiContextScope(input.userId));
  } catch {
    logWarn('composer-chat', 'rewrite_refused', { ...trace, stage: 'context' });
    return unavailable;
  }
  const pitch = input.action === 'pitch' ? pitchBlock(context.products) : null;
  if (input.action === 'pitch' && !pitch) return { ok: false, error: 'no_product' };
  const passage = input.selection ? input.text.slice(input.selection.start, input.selection.end) : input.text;
  const scope = rewriteQuoteScope(passage, input.action, X_LIMIT_PREMIUM);
  let payloadFingerprint = createHash('sha256').update(JSON.stringify({
    input, context, scope, processingCeiling: scope.editedOutputCeiling,
  })).digest('hex');
  const modelProvenance: ComposerModelProvenance = {
    targetRevision: payloadFingerprint,
    contextFingerprint: createHash('sha256').update(JSON.stringify(context)).digest('hex'),
    directive: input.directive,
    mode: input.action ?? 'custom',
    slot: 'composer_rewrite',
  };
  const quoted = quoteAiAction({ ...scope, operation: 'edit', fragment: passage,
    policyVersion: local ? 'selfhost' : entitlement!.policyVersion, payloadFingerprint });
  if (!quoted.ok) return quoted.error === 'scope_reduction_required'
    ? { ok: false, error: quoted.error } : unavailable;
  const ledger = local ? null : createAiCreditLedger(admin);
  let requestStartId: string | null = null;
  let refusal: RewriteOutcome | null = null;
  const beforeRequest = async (descriptor: ComposerModelDescriptor) => {
    if (!ledger || !entitlement || requestStartId) return;
    payloadFingerprint = composerModelPayloadFingerprint(descriptor);
    try {
      const reservation = await reserveComposerGeneration({
        accountId: input.userId, requestId,
        quote: { ...quoted.value, payloadFingerprint },
        leaseExpiresAt: new Date(Date.now() + COMPOSER_GENERATION_LEASE_MS),
      });
      if (reservation.status !== 'reserved') throw new Error('rewrite_admission_refused');
      const started = await ledger.startRequest({ accountId: input.userId }, { requestId, payloadFingerprint });
      if (!started.ok || !started.value.started) throw new Error('rewrite_start_refused');
      requestStartId = started.value.requestStartId;
    } catch (error) {
      if (error instanceof Error && error.message === 'insufficient_balance') {
        refusal = { ok: false, error: 'insufficient_credits', tier: entitlement.tier,
          resetAt: entitlement.periodEndsAt, cta: entitlement.tier === 'free' ? 'upgrade' : 'wait' };
      }
      throw error;
    }
  };
  const telemetries: ComposerModelTelemetry[] = [];
  let rewritten: string;
  let failure: ComposerCreditFailureReason = 'provider_failed';
  try {
    rewritten = await rewriteModelText({
      text: input.text,
      spend: { feature: 'composer_rewrite', userId: input.userId, workspaceId: null },
      selection: input.selection,
      directive: input.directive,
      instruction: input.instruction ?? null,
      directiveSuffix: [`Maximum ${scope.editedOutputCeiling} weighted X characters (URLs count as 23; CJK and emoji count as 2).`, pitch].filter(Boolean).join('\n'),
      context: promptContextFor(input.action, context),
      allowedWeightedLength: scope.editedOutputCeiling,
      beforeRequest,
      modelProvenance,
      onTelemetry: (telemetry) => {
        telemetries.push(telemetry);
      },
    });
    failure = 'validation_failed';
    const accepted = input.finalize && rewritten ? input.finalize(rewritten) : rewritten;
    if (!accepted || weightedLength('x', accepted) > scope.editedOutputCeiling) throw new Error('rewrite_invalid');
    rewritten = accepted;
  } catch {
    if (!requestStartId) return refusal ?? unavailable;
    await recordComposerProviderCalls({ accountId: input.userId, requestId, attempt: 1, telemetries, contributingTelemetryIndex: null })
      .catch(() => logWarn('composer-chat', 'credit_call_record_failed', { ...trace, stage: 'rewrite' }));
    await releaseComposerReservation({ accountId: input.userId, requestId, requestStartId, reason: failure })
      .catch(() => logWarn('composer-chat', 'credit_release_failed', { ...trace, stage: 'rewrite' }));
    logWarn('composer-chat', 'rewrite_failed', trace);
    return unavailable;
  }
  const text = input.selection
    ? input.text.slice(0, input.selection.start) + rewritten + input.text.slice(input.selection.end)
    : rewritten;
  if (local) return { ok: true, text };
  if (!ledger || !requestStartId) return unavailable;

  try {
    await recordComposerProviderCalls({
      accountId: input.userId,
      requestId,
      attempt: 1,
      telemetries,
      contributingTelemetryIndex: null,
    });
    const committed = await ledger.commitAiText({ accountId: input.userId }, {
      requestId, text: rewritten, allowedWeightedLength: scope.editedOutputCeiling,
      payloadFingerprint, storageFingerprint: null, modelFingerprint: null,
    });
    if (!committed.ok || committed.value.status !== 'finalized' || !committed.value.resultRef)
      throw new Error('result_commit_failed');
  } catch {
    await releaseComposerReservation({ accountId: input.userId, requestId, requestStartId, reason: 'result_uncommitted' })
      .catch(() => logWarn('composer-chat', 'credit_release_failed', { ...trace, stage: 'rewrite' }));
    logWarn('composer-chat', 'credit_finalize_failed', { ...trace, stage: 'rewrite' });
    return unavailable;
  }
  logEvent('composer-chat', 'rewrite_generated', trace);
  return { ok: true, text };
}
