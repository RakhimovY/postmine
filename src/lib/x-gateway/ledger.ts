import 'server-only';
import type { SupabaseClient } from '@supabase/supabase-js';
import { X_OPERATIONS, type XOperation } from './operations';
import { priceXFinalize } from '@/lib/spend/x-cost';
import type { ProviderUsageEntry, UsageEstimateBasis } from './types';
import type { RepliesScope } from '@/lib/replies/store';

export type GatewayAdmin = Pick<SupabaseClient, 'from' | 'rpc'>;
export type GatewayPauseReason = 'daily_credit_cap' | 'run_credit_cap' | 'ledger_unavailable';
export interface XScope {
  feature: string;
  workspaceId?: string | null;
  userId?: string | null;
  xAccountId?: string | null;
  scopeId: string;
  deadlineAtMs?: number;
  signal?: AbortSignal;
  /** Existing feature lifetime threshold; the one crossing request is allowed. */
  runCreditCap?: number | null;
  maxAttempts?: 1 | 2;
   
  retryEmpty?: boolean;
  /** Reservation and finalize waits end at deadlineAtMs (X Circle): a reservation still pending then makes no provider call. */
  boundedWaits?: boolean;
  admission?: { mode: 'adopted'; reservationId: string };
  onBeforeWire?: (reservationId: string) => Promise<void>;
}
export type GatewayReservation = { kind: 'reserved'; id: string }
  | { kind: 'pause'; reason: GatewayPauseReason };
export const REPLIES_FEATURES: Readonly<Record<string, true>> = {
  replies_sync: true, replies_context: true, replies_identity: true,
  my_replies: true, own_parents: true, home_mentions_prewarm: true,
};
/** Named feature for the reply-box Generate's target and ancestor lookups: outside REPLIES_FEATURES, so the global daily cap only. */
export const X_POST_GENERATE_FEATURE = 'x_post_generate';
export const PROVIDER_RUN_CREDIT_CAP_ENV = 'REPLIES_PROVIDER_RUN_CREDIT_CAP';
export const PROVIDER_DAILY_CREDIT_CAP_ENV = 'REPLIES_PROVIDER_DAILY_CREDIT_CAP';

export function parseCreditCap(raw: string | undefined): number | null {
  const trimmed = (raw ?? '').trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const value = Number(trimmed);
  return Number.isSafeInteger(value) && value > 0 ? value : null;
}

/** One RPC contract for wire reservations and a read-only run-cap preflight. */
function admissionArgs(scope: XScope, op: XOperation, attempt: number,
  env: Readonly<Record<string, string | undefined>>, credits?: number,
) {
  const contract = X_OPERATIONS[op];
  const replies = REPLIES_FEATURES[scope.feature] === true;
  return {
    p_provider: contract.provider, p_op: op, p_feature: scope.feature,
    p_workspace_id: scope.workspaceId ?? null, p_user_id: scope.userId ?? null,
    p_x_account_id: scope.xAccountId ?? null, p_scope_id: scope.scopeId, p_attempt: attempt,
    p_estimated_credits: credits ?? contract.credits, p_estimate_basis: contract.basis,
    p_basis_ref: contract.ref,
    p_daily_cap: parseCreditCap(env.X_API_DAILY_CREDIT_CAP),
    p_account_cap: replies ? parseCreditCap(env[PROVIDER_DAILY_CREDIT_CAP_ENV]) : null,
    p_run_cap: scope.runCreditCap ?? (replies ? parseCreditCap(env[PROVIDER_RUN_CREDIT_CAP_ENV]) : null),
  };
}

/** Preserve Replies cap-before-slice precedence without a wire call or a phantom receipt. */
export async function checkRepliesCaps(admin: GatewayAdmin, scope: XScope,
  env: Readonly<Record<string, string | undefined>> = process.env,
): Promise<GatewayPauseReason | null> {
  const args = admissionArgs(scope, 'advanced_search', 1, env, 1);
  if (args.p_daily_cap === null && args.p_account_cap === null && args.p_run_cap === null) return null;
  try {
    const { data, error } = await admin.rpc('x_api_reserve_usage', { ...args, p_check_only: true });
    if (!error && data?.kind === 'allow') return null;
    if (!error && data?.kind === 'pause' && (data.reason === 'daily_credit_cap' || data.reason === 'run_credit_cap')) return data.reason;
  } catch { /* The existing configured-cap read fails closed. */ }
  return 'ledger_unavailable';
}

export async function reserveXCall(admin: GatewayAdmin, scope: XScope, op: XOperation,
  attempt: number, env: Readonly<Record<string, string | undefined>>, credits?: number,
): Promise<GatewayReservation> {
  if (scope.admission) {
    if (op !== 'advanced_search' || scope.feature !== 'home_niche') return { kind: 'pause', reason: 'ledger_unavailable' };
    try {
      const { data, error } = await admin.from('x_api_usage').select('id')
        .eq('id', scope.admission.reservationId).eq('provider', 'twitterapi').eq('op', op)
        .eq('feature', scope.feature).eq('scope_id', scope.scopeId).eq('outcome', 'reserved')
        .eq('workspace_id', scope.workspaceId).eq('user_id', scope.userId).eq('x_account_id', scope.xAccountId).maybeSingle();
      return !error && data?.id === scope.admission.reservationId
        ? { kind: 'reserved', id: data.id } : { kind: 'pause', reason: 'ledger_unavailable' };
    } catch { return { kind: 'pause', reason: 'ledger_unavailable' }; }
  }
  try {
    const { data, error } = await admin.rpc('x_api_reserve_usage', admissionArgs(scope, op, attempt, env, credits));
    if (error || !data || typeof data !== 'object') return { kind: 'pause', reason: 'ledger_unavailable' };
    const result = data as { kind?: string; id?: string; reason?: GatewayPauseReason };
    if (result.kind === 'reserved' && typeof result.id === 'string') return { kind: 'reserved', id: result.id };
    if (result.kind === 'pause' && (result.reason === 'daily_credit_cap' || result.reason === 'run_credit_cap')) return { kind: 'pause', reason: result.reason };
  } catch { /* Admission is fail-closed on storage/transport errors. */ }
  return { kind: 'pause', reason: 'ledger_unavailable' };
}

export async function finalizeXCall(admin: GatewayAdmin, id: string, input: {
  op: XOperation; outcome: 'ok' | 'failed'; httpStatus: number | null; rowsReturned: number;
  estimatedCredits: number; estimateBasis: UsageEstimateBasis; basisRef: string;
  /** The text a post create actually sent; decides the URL price of tweet_create. */
  postText?: string;
}): Promise<boolean> {
  const priced = priceXFinalize({ provider: X_OPERATIONS[input.op].provider, op: input.op, outcome: input.outcome,
    rowsReturned: input.rowsReturned, estimatedCredits: input.estimatedCredits, postText: input.postText }, new Date());
  try {
    const { data, error } = await admin.rpc('x_api_finalize_usage', {
      p_id: id, p_outcome: input.outcome, p_http_status: input.httpStatus,
      p_rows_returned: input.rowsReturned, p_estimated_credits: input.estimatedCredits,
      p_estimate_basis: input.estimateBasis, p_basis_ref: input.basisRef,
      p_cost_usd: priced.costUsd, p_price_ref: priced.priceRef,
    });
    return !error && data === true;
  } catch { return false; }
}

export type WireUsage = ProviderUsageEntry & { reservationId: string; attempt: number };

export interface XUsageEstimate {
  estimatedCredits: number;
  estimateBasis: UsageEstimateBasis;
}

/** Estimates include stranded reservations; an unreadable ledger is not a zero-cost run. */
export async function readXUsageEstimates(admin: GatewayAdmin, scope: XScope): Promise<XUsageEstimate[] | null> {
  const estimates: XUsageEstimate[] = [];
  try {
    for (let offset = 0; ; offset += 1_000) {
      const { data, error } = await admin.from('x_api_usage')
        .select('estimated_credits,estimate_basis').eq('provider', 'twitterapi')
        .eq('feature', scope.feature).eq('scope_id', scope.scopeId)
        .order('id').range(offset, offset + 999);
      if (error || !data) return null;
      for (const row of data) estimates.push({ estimatedCredits: Number(row.estimated_credits), estimateBasis: row.estimate_basis });
      if (data.length < 1_000) return estimates;
    }
  } catch { return null; }
}

export interface XUsageReceipt {
  id: string;
  outcome: 'reserved' | 'ok' | 'failed';
  estimatedCredits: number;
  rowsReturned: number;
}

/** Read confirmed gateway receipts without creating a feature-local accounting sink. */
export async function readXUsageReceipts(admin: GatewayAdmin, scope: XScope, ids: readonly string[]): Promise<XUsageReceipt[] | null> {
  if (ids.length === 0) return [];
  try {
    const { data, error } = await admin.from('x_api_usage').select('id,outcome,estimated_credits,rows_returned')
      .eq('scope_id', scope.scopeId).eq('feature', scope.feature).in('id', [...ids]);
    return error || !data ? null : data.map((row) => ({
      id: row.id, outcome: row.outcome, estimatedCredits: Number(row.estimated_credits), rowsReturned: row.rows_returned,
    }));
  } catch { return null; }
}

/** Home's SQL-pinned full-page receipt; its basis_ref is a durable admission fence. */
export const FEEDS_RESERVATIONS = {
  advanced_search: {
    credits: 300,
    basis: 'pilot_observed' as const,
    ref: 'feeds full-page reservation: 15 credits/row x 20 rows (INTEGRATION.md:7)',
  },
};
/** Read-only evidence; these observations never authorize retry or finalize a row. */
export type FeedsCallEvidence =
  | { kind: 'reserved' | 'ok' | 'failed'; admissionReceiptId: string; requestId: string; op: 'advanced_search';
      httpStatus: number | null; estimatedCredits: number; feature: string; provider: string }
  | { kind: 'unavailable' | 'missing_or_mismatched' };
export type FeedsOperationEvidence =
  | { kind: 'known'; rows: readonly Extract<FeedsCallEvidence, { kind: 'reserved' | 'ok' | 'failed' }>[] }
  | { kind: 'unavailable' };

function callEvidence(row: unknown, requestId: string): Extract<FeedsCallEvidence, { kind: 'reserved' | 'ok' | 'failed' }> | null {
  if (!row || typeof row !== 'object') return null;
  const value = row as Record<string, unknown>;
  if (typeof value.id !== 'string' || value.id.length === 0 || value.scope_id !== requestId
    || value.op !== 'advanced_search' || !['reserved', 'ok', 'failed'].includes(String(value.outcome))
    || !(value.http_status === null || (typeof value.http_status === 'number' && Number.isInteger(value.http_status)))
    || !Number.isFinite(Number(value.estimated_credits)) || typeof value.feature !== 'string' || typeof value.provider !== 'string') return null;
  return { kind: value.outcome as 'reserved' | 'ok' | 'failed', admissionReceiptId: value.id, requestId, op: 'advanced_search',
    httpStatus: value.http_status as number | null, estimatedCredits: Number(value.estimated_credits), feature: value.feature, provider: value.provider };
}

function scopedEvidence(admin: GatewayAdmin, scope: RepliesScope, requestId: string) {
  return admin.from('x_api_usage').select('id,scope_id,op,outcome,http_status,estimated_credits,feature,provider')
    .eq('workspace_id', scope.workspaceId).eq('user_id', scope.userId)
    .eq('x_account_id', scope.xAccountId).eq('scope_id', requestId);
}

export async function readFeedsCallEvidence(
  admin: GatewayAdmin, scope: RepliesScope, input: { requestId: string; admissionReceiptId: string },
): Promise<FeedsCallEvidence> {
  try {
    const { data, error } = await scopedEvidence(admin, scope, input.requestId).eq('id', input.admissionReceiptId);
    if (error) return { kind: 'unavailable' };
    if (!Array.isArray(data) || data.length !== 1) return { kind: 'missing_or_mismatched' };
    const evidence = callEvidence(data[0], input.requestId);
    return evidence?.admissionReceiptId === input.admissionReceiptId ? evidence : { kind: 'missing_or_mismatched' };
  } catch { return { kind: 'unavailable' }; }
}

export async function readFeedsOperationEvidence(
  admin: GatewayAdmin, scope: RepliesScope, requestId: string,
): Promise<FeedsOperationEvidence> {
  try {
    const { data, error } = await scopedEvidence(admin, scope, requestId);
    if (error || !Array.isArray(data)) return { kind: 'unavailable' };
    const rows: Extract<FeedsCallEvidence, { kind: 'reserved' | 'ok' | 'failed' }>[] = [];
    for (const row of data) {
      const evidence = callEvidence(row, requestId);
      if (!evidence) return { kind: 'unavailable' };
      rows.push(evidence);
    }
    // Every retained ordinal participates, including a fence whose usage row has disappeared.
    const fences = await admin.from('home_source_reservations').select('usage_id,home_scopes!inner(user_id,workspace_id,x_account_id)')
      .eq('operation_id', requestId).eq('home_scopes.user_id', scope.userId)
      .eq('home_scopes.workspace_id', scope.workspaceId).eq('home_scopes.x_account_id', scope.xAccountId);
    if (fences.error || !Array.isArray(fences.data) || fences.data.some((fence) => !rows.some((row) => row.admissionReceiptId === fence.usage_id))) {
      return { kind: 'unavailable' };
    }
    return { kind: 'known', rows };
  } catch { return { kind: 'unavailable' }; }
}

export interface XUsageSummary {
  estimatedCredits: number;
  calls: number;
  operationCalls: Record<string, number>;
}
/** Lifetime scope totals include stranded reservations; failed before-wire hooks are not sent calls. */
export async function readXUsageSummary(admin: GatewayAdmin, scope: XScope): Promise<XUsageSummary | null> {
  const summary: XUsageSummary = { estimatedCredits: 0, calls: 0, operationCalls: {} };
  try {
    for (let offset = 0; ; offset += 1_000) {
      const { data, error } = await admin.from('x_api_usage').select('op,outcome,http_status,estimated_credits')
        .eq('feature', scope.feature).eq('scope_id', scope.scopeId).eq('provider', 'twitterapi')
        .order('id').range(offset, offset + 999);
      if (error || !data) return null;
      for (const row of data) {
        const credits = Number(row.estimated_credits);
        summary.estimatedCredits += credits;
        if (row.outcome !== 'failed' || row.http_status !== null || credits > 0) {
          summary.calls++;
          summary.operationCalls[row.op] = (summary.operationCalls[row.op] ?? 0) + 1;
        }
      }
      if (data.length < 1_000) return summary;
    }
  } catch { return null; }
}

