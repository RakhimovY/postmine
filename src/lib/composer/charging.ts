import 'server-only';

import type { SupabaseClient } from '@supabase/supabase-js';

import { createAiCreditLedger } from '@/lib/ai-credits/ledger';
import type { RecordProviderCallInput } from '@/lib/ai-credits/ledger';
import type { ActionQuote, RequestResult } from '@/lib/ai-credits/contracts';
import { createAdminSupabase } from '@/lib/services/supabase';
import type { ComposerModelTelemetry } from './one-call';
const INPUT_USAGE_KIND = 'input_tokens';
const OUTPUT_USAGE_KIND = 'output_tokens';
const AUTHORITATIVE_USAGE_KIND = 'authoritative_usage';
const REQUEST_USAGE_KIND = 'request';


export type ComposerCreditFailureReason = 'provider_failed' | 'validation_failed' | 'result_uncommitted' | 'user_cancelled';
export type ComposerRateIds = {
  input_tokens: string | null;
  output_tokens: string | null;
};

function requireDate(now: Date): string {
  if (!Number.isFinite(now.getTime())) throw new Error('invalid_entitlement_time');
  return now.toISOString();
}

function isUsageCount(value: number | null): value is number {
  return value !== null && Number.isSafeInteger(value) && value >= 0;
}

function hasMalformedOptionalCount(value: number | null): boolean {
  return value !== null && (!Number.isSafeInteger(value) || value < 0);
}

function authoritativeUsage(telemetry: ComposerModelTelemetry): Record<string, unknown> {
  return {
    inputTokens: telemetry.inputTokens,
    outputTokens: telemetry.outputTokens,
    reasoningTokens: telemetry.reasoningTokens,
    cachedTokens: telemetry.cachedTokens,
    totalTokens: telemetry.totalTokens,
    finishReason: telemetry.finishReason,
  };
}

function recordBase(input: {
  accountId: string;
  requestId: string;
  attempt: number;
  telemetry: ComposerModelTelemetry;
  modelFingerprint?: string | null;
}) {
  return {
    accountId: input.accountId,
    requestId: input.requestId,
    attempt: input.attempt,
    provider: input.telemetry.provider,
    model: input.telemetry.model,
    rawAuthoritativeUsage: authoritativeUsage(input.telemetry),
    modelFingerprint: input.modelFingerprint ?? null,
  };
}

export function composerProviderCallRecords(input: {
  accountId: string;
  requestId: string;
  attempt: number;
  telemetries: readonly ComposerModelTelemetry[];
  contributingTelemetryIndex: number | null;
  rates: ReadonlyMap<string, ComposerRateIds>;
  modelFingerprint?: string | null;
}): RecordProviderCallInput[] {
  const records: RecordProviderCallInput[] = [];
  let providerCallIndex = 0;

  for (const [telemetryIndex, telemetry] of input.telemetries.entries()) {
    if (telemetry.googleAiCalls === 0) continue;
    providerCallIndex += 1;
    const base = recordBase({ ...input, telemetry });
    const callPrefix = `composer:${input.requestId}:${input.attempt}:${providerCallIndex}`;
    const contributes = telemetryIndex === input.contributingTelemetryIndex;

    if (telemetry.terminalReason !== 'completed') {
      records.push({
        ...base,
        callId: `${callPrefix}:terminal`,
        usageKind: REQUEST_USAGE_KIND,
        providerUnits: null,
        rateId: null,
        contributes: false,
        outcome: 'failed',
      });
      continue;
    }

    const inputTokens = telemetry.inputTokens;
    const outputTokens = telemetry.outputTokens;
    const rate = input.rates.get(`${telemetry.provider}/${telemetry.model}`);
    const inputRateId = rate?.input_tokens ?? null;
    const outputRateId = rate?.output_tokens ?? null;
    const usageMissing = inputTokens === null || outputTokens === null;
    const usageMalformed = !usageMissing && (
      !isUsageCount(inputTokens)
      || !isUsageCount(outputTokens)
      || hasMalformedOptionalCount(telemetry.reasoningTokens)
      || hasMalformedOptionalCount(telemetry.cachedTokens)
      || hasMalformedOptionalCount(telemetry.totalTokens)
    );
    const rateMissing = inputRateId === null || outputRateId === null;
    if (rateMissing) throw new Error(`ai_credit_rate_not_found:${telemetry.provider}/${telemetry.model}`);

    if (usageMissing || usageMalformed) {
      records.push({
        ...base,
        callId: `${callPrefix}:usage`,
        usageKind: AUTHORITATIVE_USAGE_KIND,
        providerUnits: null,
        rateId: null,
        contributes,
        outcome: contributes
          ? usageMissing ? 'missing_usage' : 'malformed_usage'
          : 'rejected',
      });
      continue;
    }

    const outcome = contributes ? 'succeeded' as const : 'rejected' as const;
    records.push({
      ...base,
      callId: `${callPrefix}:input`,
      usageKind: INPUT_USAGE_KIND,
      providerUnits: BigInt(inputTokens),
      rateId: inputRateId,
      contributes,
      outcome,
    }, {
      ...base,
      callId: `${callPrefix}:output`,
      usageKind: OUTPUT_USAGE_KIND,
      providerUnits: BigInt(outputTokens),
      rateId: outputRateId,
      contributes,
      outcome,
    });
  }

  return records;
}

async function requestPolicyId(
  client: SupabaseClient,
  input: { accountId: string; requestId: string },
): Promise<string> {
  const { data, error } = await client
    .from('ai_credit_requests')
    .select('policy_id')
    .eq('account_id', input.accountId)
    .eq('request_id', input.requestId)
    .single();
  if (error) throw new Error(`ai_credit_request_read_failed:${error.message}`);
  if (!data || typeof data.policy_id !== 'string') throw new Error('ai_credit_request_not_found');
  return data.policy_id;
}

async function composerRateIds(
  client: SupabaseClient,
  input: { policyId: string; provider: string; model: string },
): Promise<ComposerRateIds> {
  const { data, error } = await client
    .from('ai_budget_rates')
    .select('id,usage_kind')
    .eq('policy_id', input.policyId)
    .eq('provider', input.provider)
    .eq('model', input.model)
    .in('usage_kind', [INPUT_USAGE_KIND, OUTPUT_USAGE_KIND]);
  if (error) throw new Error(`ai_credit_rate_read_failed:${error.message}`);
  const rates: ComposerRateIds = { input_tokens: null, output_tokens: null };
  for (const row of data ?? []) {
    if (typeof row.id !== 'string') continue;
    if (row.usage_kind === INPUT_USAGE_KIND) {
      rates.input_tokens = row.id;
    } else if (row.usage_kind === OUTPUT_USAGE_KIND) {
      rates.output_tokens = row.id;
    }
  }
  if (!rates.input_tokens || !rates.output_tokens) {
    throw new Error(`ai_credit_rate_not_found:${input.provider}/${input.model}`);
  }
  return rates;
}

/** Call at the model boundary, after admission but before provider work. */
export async function requireComposerRates(input: {
  accountId: string;
  requestId: string;
  provider: string;
  model: string;
}): Promise<void> {
  const client = createAdminSupabase();
  const policyId = await requestPolicyId(client, input);
  await composerRateIds(client, { policyId, provider: input.provider, model: input.model });
}

async function completedComposerRates(
  client: SupabaseClient,
  input: { accountId: string; requestId: string; telemetries: readonly ComposerModelTelemetry[] },
): Promise<ReadonlyMap<string, ComposerRateIds>> {
  const rates = new Map<string, ComposerRateIds>();
  let policyId: string | null = null;
  for (const telemetry of input.telemetries) {
    if (telemetry.googleAiCalls === 0 || telemetry.terminalReason !== 'completed') continue;
    const key = `${telemetry.provider}/${telemetry.model}`;
    if (rates.has(key)) continue;
    policyId ??= await requestPolicyId(client, input);
    rates.set(key, await composerRateIds(client, {
      policyId, provider: telemetry.provider, model: telemetry.model,
    }));
  }
  return rates;
}

export async function recordComposerProviderCalls(input: {
  accountId: string;
  requestId: string;
  attempt: number;
  telemetries: readonly ComposerModelTelemetry[];
  contributingTelemetryIndex: number | null;
  modelFingerprint?: string | null;
}): Promise<void> {
  const client = createAdminSupabase();
  const rates = await completedComposerRates(client, input);
  const ledger = createAiCreditLedger(client);
  const records = composerProviderCallRecords({ ...input, rates });
  for (const record of records) {
    const result = await ledger.recordProviderCall(record);
    if (!result.ok) throw new Error(result.error);
  }
}

/** One trusted quote, frozen before the model. Joining never extends or redispatches it. */
export async function reserveComposerGeneration(input: {
  accountId: string;
  requestId: string;
  quote: ActionQuote;
  leaseExpiresAt: Date;
}): Promise<RequestResult> {
  if (input.quote.resource !== 'ai') throw new Error('native_class_ambiguous');
  const result = await createAiCreditLedger(createAdminSupabase()).reserve(
    { accountId: input.accountId },
    { requestId: input.requestId, quote: input.quote, leaseExpiresAt: requireDate(input.leaseExpiresAt), dispatchEvidenceRef: null },
  );
  if (!result.ok) throw new Error(result.error);
  if ('effectiveSource' in result.value) throw new Error('native_class_ambiguous');
  return result.value;
}






/** A real server-observed failure is recorded and released atomically, never inferred from a lease. */
export async function releaseComposerReservation(input: {
  accountId: string;
  requestId: string;
  requestStartId: string | null;
  reason: ComposerCreditFailureReason;
}): Promise<void> {
  const result = await createAiCreditLedger(createAdminSupabase()).failAi(
    { accountId: input.accountId }, { requestId: input.requestId, requestStartId: input.requestStartId, reason: input.reason },
  );
  if (!result.ok) throw new Error(result.error);
}
