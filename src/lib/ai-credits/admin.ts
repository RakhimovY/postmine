import 'server-only';

import { createAdminSupabase } from '@/lib/services/supabase';
import { INT64_MAX, INT64_MIN } from './arithmetic';
import type { AiBudgetTier, AiCreditRpcClient } from './ledger';
import type { Resource } from './contracts';

export interface InspectAiCreditsInput {
  accountId?: string;
  tier?: AiBudgetTier;
}

export interface AiCreditPolicyInspection {
  id: string;
  version: string;
  tier: AiBudgetTier;
  grantUnits: bigint;
  intervalKind: 'lifetime' | 'growth_week' | 'subscription_month';
  effectiveAt: string;
}

export interface AiCreditPeriodSummary {
  periodId: string;
  accountId: string;
  tier: AiBudgetTier;
  status: 'active' | 'expired';
  policyVersion: string;
  resource: Resource;
  sourceKind: 'historical' | 'permanent_starter' | 'billing_v2_free_launch' | 'mission' | 'paid_base' | 'paid_delta';
  evidenceRef: string | null;
  baseGrantId: string | null;
  retiredAt: string | null;
  revokedAt: string | null;
  refundHoldId: string | null;
  grantUnits: bigint;
  bonusUnits: bigint;
  reservedUnits: bigint;
  spentUnits: bigint;
  expiredUnits: bigint;
  spendableUnits: bigint;
}

export interface AiCreditRequestInspection {
  requestId: string;
  periodId: string | null;
  resource: Resource;
  fundingKind: 'user_metered' | 'legacy_unmetered' | 'postmine_sponsored';
  status: 'reserved' | 'unknown' | 'finalized' | 'released' | 'revoked' | 'incident';
  reservedUnits: bigint;
  chargedUnits: bigint;
  leaseExpiresAt: string;
  terminalReason: string | null;
}

export interface AiCreditRequestBucket {
  count: number;
  heldUnits: bigint;
}

export interface AiCreditCappedSummary {
  count: number;
  absorbedUnits: bigint;
}

export interface AiCreditInspection {
  scope: { accountId: string | null; tier: AiBudgetTier | null };
  policies: AiCreditPolicyInspection[];
  periods: AiCreditPeriodSummary[];
  requests: AiCreditRequestInspection[];
  requestBuckets: Record<Resource, {
    reserved: AiCreditRequestBucket;
    incident: AiCreditRequestBucket;
    capped: AiCreditRequestBucket;
  }>;
  capped: AiCreditCappedSummary;
  incidents: Array<Record<string, unknown>>;
  operatorActions: Array<Record<string, unknown>>;
}

export type AiCreditOperatorOperation =
  | { operation: 'grant-account'; accountId: string; resource: Resource; units: bigint }
  | { operation: 'grant-tier'; tier: AiBudgetTier; resource: Resource; units: bigint }
  | { operation: 'negative-adjustment'; accountId: string; resource: Resource; units: bigint }
  | { operation: 'reconcile'; accountId?: string; requestId?: string };

export interface AiCreditOperatorMetadata {
  previewToken: string;
  idempotencyKey: string;
  actor: string;
  reason: string;
}

export interface AiCreditOperatorResult {
  outcome: 'preview' | 'applied' | 'replay' | 'no_change';
  operation: AiCreditOperatorOperation['operation'];
  previewToken: string;
  actionId: string | null;
  deltaUnits: bigint;
  affectedPeriodIds: string[];
  affectedCount: number;
  before: AiCreditPeriodSummary[];
  after: AiCreditPeriodSummary[];
  details: Record<string, unknown>;
}

type JsonRecord = Record<string, unknown>;

function requireRecord(value: unknown, label: string): JsonRecord {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`invalid_${label}`);
  }
  return value as JsonRecord;
}

function requireString(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.length === 0) throw new Error(`invalid_${label}`);
  return value;
}

function parseUnit(value: unknown, label: string): bigint {
  if (typeof value !== 'string' || !/^-?(0|[1-9]\d*)$/.test(value)) {
    throw new Error(`invalid_${label}`);
  }
  const parsed = BigInt(value);
  if (parsed < INT64_MIN || parsed > INT64_MAX) throw new Error(`invalid_${label}`);
  return parsed;
}

function parseCount(value: unknown, label: string): number {
  if (!Number.isSafeInteger(value) || Number(value) < 0) throw new Error(`invalid_${label}`);
  return Number(value);
}

function parseRequestBucket(value: unknown, label: string): AiCreditRequestBucket {
  const bucket = requireRecord(value, label);
  if (typeof bucket.heldUnits !== 'bigint') throw new Error(`invalid_${label}`);
  return {
    count: parseCount(bucket.count, `${label}_count`),
    heldUnits: bucket.heldUnits,
  };
}

function parseCappedSummary(value: unknown): AiCreditCappedSummary {
  const capped = requireRecord(value, 'capped');
  const count = parseCount(capped.count, 'capped_count');
  if (typeof capped.absorbedUnits !== 'bigint' || capped.absorbedUnits < BigInt(0)) {
    throw new Error('invalid_capped_absorbed_units');
  }
  return { count, absorbedUnits: capped.absorbedUnits };
}

function normalizeUnitFields(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(normalizeUnitFields);
  if (!value || typeof value !== 'object') return value;

  return Object.fromEntries(Object.entries(value as JsonRecord).map(([key, child]) => [
    key,
    key.endsWith('Units') ? parseUnit(child, key) : normalizeUnitFields(child),
  ]));
}

function parsePeriodSummary(value: unknown): AiCreditPeriodSummary {
  const normalized = requireRecord(value, 'period_summary');
  const tier = normalized.tier;
  const status = normalized.status;
  if (tier !== 'guest' && tier !== 'free' && tier !== 'starter' && tier !== 'pro' && tier !== 'advanced') throw new Error('invalid_period_tier');
  if (status !== 'active' && status !== 'expired') throw new Error('invalid_period_status');
  if (!['ai','publishing','api_reply'].includes(String(normalized.resource))) throw new Error('invalid_period_resource');
  return normalized as unknown as AiCreditPeriodSummary;
}

function parseInspection(value: unknown): AiCreditInspection {
  const normalized = requireRecord(normalizeUnitFields(value), 'inspection_response');
  if (!Array.isArray(normalized.policies) || !Array.isArray(normalized.periods)) {
    throw new Error('invalid_inspection_response');
  }
  if (!Array.isArray(normalized.requests) || !Array.isArray(normalized.incidents)) {
    throw new Error('invalid_inspection_response');
  }
  if (!Array.isArray(normalized.operatorActions)) throw new Error('invalid_inspection_response');
  const requestBuckets = requireRecord(normalized.requestBuckets, 'request_buckets');
  const parsedBuckets = {} as AiCreditInspection['requestBuckets'];
  for (const resource of ['ai', 'publishing', 'api_reply'] as const) {
    const buckets = requireRecord(requestBuckets[resource], `${resource}_request_buckets`);
    parsedBuckets[resource] = {
      reserved: parseRequestBucket(buckets.reserved, `${resource}_reserved_request_bucket`),
      incident: parseRequestBucket(buckets.incident, `${resource}_incident_request_bucket`),
      capped: parseRequestBucket(buckets.capped, `${resource}_capped_request_bucket`),
    };
  }
  return {
    ...(normalized as unknown as AiCreditInspection),
    periods: normalized.periods.map(parsePeriodSummary),
    requestBuckets: parsedBuckets,
    capped: parseCappedSummary(normalized.capped),
  };
}

function parseOperationResult(value: unknown): AiCreditOperatorResult {
  const normalized = requireRecord(normalizeUnitFields(value), 'operator_response');
  const outcome = normalized.outcome;
  if (!['preview', 'applied', 'replay', 'no_change'].includes(String(outcome))) {
    throw new Error('invalid_operator_outcome');
  }
  if (!Array.isArray(normalized.affectedPeriodIds)) throw new Error('invalid_affected_period_ids');
  if (!Array.isArray(normalized.before) || !Array.isArray(normalized.after)) {
    throw new Error('invalid_operator_summaries');
  }
  const details = requireRecord(normalized.details, 'operator_details');
  return {
    outcome: outcome as AiCreditOperatorResult['outcome'],
    operation: requireString(normalized.operation, 'operator_operation') as AiCreditOperatorResult['operation'],
    previewToken: requireString(normalized.previewToken, 'preview_token'),
    actionId: normalized.actionId === null ? null : requireString(normalized.actionId, 'action_id'),
    deltaUnits: parseUnit(String(normalized.deltaUnits), 'delta_units'),
    affectedPeriodIds: normalized.affectedPeriodIds.map((id) => requireString(id, 'period_id')),
    affectedCount: parseCount(normalized.affectedCount, 'affected_count'),
    before: normalized.before.map(parsePeriodSummary),
    after: normalized.after.map(parsePeriodSummary),
    details,
  };
}

function requirePositiveUnits(value: bigint): string {
  if (value <= BigInt("0") || value > INT64_MAX) throw new RangeError('invalid_units');
  return value.toString();
}

function operationPayload(input: AiCreditOperatorOperation): JsonRecord {
  switch (input.operation) {
    case 'grant-account':
    case 'negative-adjustment':
      return { accountId: input.accountId, resource: input.resource, units: requirePositiveUnits(input.units) };
    case 'grant-tier':
      return { tier: input.tier, resource: input.resource, units: requirePositiveUnits(input.units) };
    case 'reconcile':
      return { accountId: input.accountId ?? null, requestId: input.requestId ?? null };
  }
}

function validateMetadata(metadata: AiCreditOperatorMetadata): void {
  for (const [field, value] of Object.entries(metadata)) {
    if (typeof value !== 'string' || value.trim().length === 0) throw new Error(`invalid_${field}`);
  }
}

async function callRpc(
  client: AiCreditRpcClient,
  name: string,
  args: Record<string, unknown>,
): Promise<unknown> {
  const { data, error } = await client.rpc(name, args);
  if (error) throw new Error(`[ai-credits] ${name} failed: ${error.message}`);
  return data;
}

async function executeOperation(
  client: AiCreditRpcClient,
  input: AiCreditOperatorOperation,
  metadata: AiCreditOperatorMetadata | null,
): Promise<AiCreditOperatorResult> {
  if (metadata) validateMetadata(metadata);
  const data = await callRpc(client, 'ai_credit_operator_operation', {
    p_operation: input.operation,
    p_payload: operationPayload(input),
    p_apply: metadata !== null,
    p_preview_token: metadata?.previewToken ?? null,
    p_idempotency_key: metadata?.idempotencyKey ?? null,
    p_actor: metadata?.actor ?? null,
    p_reason: metadata?.reason ?? null,
  });
  return parseOperationResult(data);
}

export function createAiCreditAdmin(client: AiCreditRpcClient) {
  return {
    async inspect(input: InspectAiCreditsInput): Promise<AiCreditInspection> {
      if (!input.accountId && !input.tier) throw new Error('inspection_scope_required');
      const data = await callRpc(client, 'ai_credit_operator_inspect', {
        p_account_id: input.accountId ?? null,
        p_tier: input.tier ?? null,
      });
      return parseInspection(data);
    },

    preview(input: AiCreditOperatorOperation): Promise<AiCreditOperatorResult> {
      return executeOperation(client, input, null);
    },

    apply(
      input: AiCreditOperatorOperation,
      metadata: AiCreditOperatorMetadata,
    ): Promise<AiCreditOperatorResult> {
      return executeOperation(client, input, metadata);
    },
  };
}

export function createServerAiCreditAdmin() {
  return createAiCreditAdmin(createAdminSupabase());
}
