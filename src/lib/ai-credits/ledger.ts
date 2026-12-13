import 'server-only';

import { z } from 'zod';
import { weightedLength } from '@/lib/platforms/weighted';
import { INT64_MAX } from './arithmetic';
import { unitsSchema as units, allocationSchema as allocation, periodSchema as period, snapshotSchema as snapshot } from './wire-schema';
import type {
  Owner, Result, LedgerError, Snapshot, RequestResult, GrantResult, MissionProof, PaidOrderProof,
  ActionQuote, DispatchPart, DispatchAdmission, FinalizeProof, PaidRefundHold, RefundResolution,
  ReconciliationEvidence, LegacyNativeAdmission, SponsoredAiInput, SponsoredAiAdmission, SponsoredStart, HomeInvocation, PaidTier,
} from './contracts';
export interface AiCreditRpcClient {
  rpc(name: string, args: Record<string, unknown>): PromiseLike<{ data: unknown; error: { message: string } | null }>;
}
export interface RecordProviderCallInput {
  accountId: string; requestId: string; attempt: number; callId: string;
  provider: string; model: string; usageKind: string;
  rawAuthoritativeUsage: Record<string, unknown> | null;
  providerUnits: bigint | null; rateId: string | null; contributes: boolean;
  outcome: 'succeeded' | 'failed' | 'rejected' | 'missing_usage' | 'malformed_usage';
  modelFingerprint: string | null;
}
export type AiBudgetTier = 'guest' | 'free' | PaidTier;
 
export type ChatTurnCharge = { chargeRequestId: string; credits: number; policyVersion: string; resultFingerprint: string };

const sponsor = z.object({ operationReceiptId: z.string().min(1), admissionReceiptId: z.string().min(1), requestRecordId: z.string().uuid(), providerCostPolicyVersion: z.string().min(1), slotRevision: z.number().int().nonnegative(), requestStartId: z.string().uuid().nullable(), startedAt: z.string().nullable(), dispatchClosed: z.boolean(), neverStartedEvidenceRef: z.string().nullable(), storageFingerprint: z.string().regex(/^[a-f0-9]{64}$/), modelFingerprint: z.string().regex(/^[a-f0-9]{64}$/) });
export const requestResultSchema = z.object({ disposition: z.enum(['admitted', 'joined', 'replay']), requestId: z.string().min(1), status: z.enum(['reserved', 'unknown', 'finalized', 'released', 'revoked']), allocations: z.array(allocation), chargedUnits: units, releasedUnits: units, resultRef: z.string().nullable(), snapshotRevision: z.string().nullable(), sponsor: sponsor.nullable() });
const committedRequest = requestResultSchema.refine((request) => request.status === 'finalized' && request.resultRef !== null, 'result_commit_failed');
const grant = z.object({ disposition: z.enum(['applied', 'replay', 'preserved']), grantIds: z.array(z.string().uuid()), snapshotRevision: z.string().min(1) });
const nativeAdmission = z.object({ request: requestResultSchema, effectiveSource: z.literal('legacy_paid_period'), legacyProofRef: z.string().min(1), nominalUnits: z.union([z.literal(1), z.literal(15)]), quotaDebit: z.literal(0), allocations: z.tuple([]), originalPeriodEnd: z.string() });
const reservation = z.union([requestResultSchema, nativeAdmission]);
const dispatch = z.object({ dispatchRequestId: z.string().min(1), parts: z.array(z.object({ stepId: z.string().min(1), request: reservation })), snapshotRevision: z.string().nullable() });
const refund = z.object({ holdId: z.string().min(1), disposition: z.enum(['held', 'replay']), state: z.enum(['held', 'unknown', 'released', 'revoked']), firstOrderId: z.string(), period, grantIds: z.array(z.string().uuid()), orderIds: z.array(z.string()), deadlineInclusive: z.string(), snapshotRevision: z.string().min(1) });
const admission = sponsor.extend({ disposition: z.enum(['admitted', 'joined', 'replay']), requestId: z.string(), payer: z.literal('postmine'), userDebit: z.literal(0), missionEligible: z.literal(false), status: requestResultSchema.shape.status, resultRef: z.string().nullable() });
const start = z.union([z.object({ started: z.literal(true), requestStartId: z.string().uuid() }), z.object({ started: z.literal(false), disposition: z.enum(['already_started', 'terminal', 'context_lost']) })]);
const providerCall = z.object({ outcome: z.enum(['recorded', 'replay']), attempt: z.number().int().positive(), callId: z.string().min(1), calculatedUnits: units.nullable() });
const errors: Record<LedgerError, true> = {
  account_not_found: true, permanent_account_required: true, snapshot_unavailable: true,
  invalid_units: true, overflow: true, invalid_period: true, policy_unresolved: true,
  scope_reduction_required: true, native_class_ambiguous: true, insufficient_balance: true,
  idempotency_conflict: true, request_not_found: true, request_in_progress: true,
  request_cancelled: true, already_finalized: true, result_commit_failed: true,
  evidence_unavailable: true, evidence_mismatch: true, order_unpaid: true, order_revoked: true,
  product_unmapped: true, legacy_consideration_mismatch: true, legacy_exit_pending: true,
  coverage_gap: true, release_not_approved: true, cohort_mismatch: true, namespace_not_open: true,
  home_context_lost: true, home_revision_conflict: true, cost_policy_unavailable: true,
  refund_hold: true, refund_ineligible: true, refund_hold_not_found: true,
  refund_resolution_conflict: true, reconciliation_required: true,
};

function wire(value: unknown): unknown {
  if (typeof value === 'bigint') {
    if (value < BigInt('0')) throw new RangeError('invalid_units');
    if (value > INT64_MAX) throw new RangeError('overflow');
    return value.toString();
  }
  if (Array.isArray(value)) return value.map(wire);
  if (value !== null && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, field]) => [key, wire(field)]));
  return value;
}

/** The character count and hash of one settled text (the text itself is never passed to billing). */
export type DictationTextFacts = { charCount: number; resultFingerprint: string; payloadFingerprint: string };
/** One dictation settlement: the session hold, its real band, and the rewrite request when one ran. */
export type DictationSettlement = {
  sessionRequestId: string;
  bandRequestId: string;
  bandQuote: ActionQuote;
  bandLeaseExpiresAt: string;
  band: DictationTextFacts;
  rewrite?: DictationTextFacts & { requestId: string };
};
/** The admission of one dictation session: whether it was admitted, and the earlier sessions it superseded (with their start). */
export type DictationAdmission = { admitted: boolean; closed: Array<{ requestId: string; createdAt: string }> };
export interface AiCreditLedger {
  readSnapshot(owner: Owner): Promise<Result<Snapshot>>;
  readRequest(owner: Owner, input: { requestId: string }): Promise<Result<RequestResult>>;
  grantStarter(owner: Owner, input: { authority: 'permanent_create' | 'permanent_convert'; lifecycleRef: string }): Promise<Result<GrantResult>>;
  grantMission(owner: Owner, proof: MissionProof): Promise<Result<GrantResult>>;
  applyPaidPackage(owner: Owner, proof: PaidOrderProof): Promise<Result<GrantResult>>;
  applyUpgradeDelta(owner: Owner, input: { proof: PaidOrderProof; baseGrantId: string; effectiveAt: string }): Promise<Result<GrantResult>>;
  reserve(owner: Owner, input: { requestId: string; quote: ActionQuote; leaseExpiresAt: string; dispatchEvidenceRef: string | null }): Promise<Result<RequestResult | LegacyNativeAdmission>>;
  reserveDispatch(owner: Owner, input: { dispatchRequestId: string; parts: readonly DispatchPart[]; leaseExpiresAt: string; dispatchEvidenceRef: string }): Promise<Result<DispatchAdmission>>;
  finalize(owner: Owner, input: { requestId: string; proof: FinalizeProof }): Promise<Result<RequestResult>>;
  cancel(owner: Owner, input: { requestId: string; reason: 'user_cancelled' | 'provider_failed' | 'validation_failed' | 'result_uncommitted'; evidenceRef: string | null }): Promise<Result<RequestResult>>;
  beginPaidRefund(owner: Owner, input: { holdId: string; firstOrderId: string; operatorAuthorizationRef: string }): Promise<Result<PaidRefundHold>>;
  resolvePaidRefund(owner: Owner, input: RefundResolution): Promise<Result<PaidRefundHold>>;
  revokePaidPackage(owner: Owner, input: { orderId: string; refundOrRevokeId: string; holdId: string | null; confirmedEvidenceRef: string; issuer: string }): Promise<Result<GrantResult>>;
  reconcile(owner: Owner, input: { requestId: string | null; orderId: string | null; evidence: ReconciliationEvidence }): Promise<Result<RequestResult | GrantResult>>;
  admitSponsoredAi(owner: Owner, input: SponsoredAiInput): Promise<Result<SponsoredAiAdmission>>;
  startSponsoredAi(owner: Owner, input: { requestId: string; homeInvocation: HomeInvocation; slotRevision: number; storageFingerprint: string; modelFingerprint: string; admissionReceiptId: string }): Promise<Result<SponsoredStart>>;
  recordProviderCall(input: RecordProviderCallInput): Promise<Result<z.infer<typeof providerCall>>>;
  /** Existing server result-owner port, not a client proof or issuance API. */
  startRequest(owner: Owner, input: { requestId: string; payloadFingerprint: string }): Promise<Result<SponsoredStart>>;
  failAi(owner: Owner, input: { requestId: string; requestStartId: string | null; reason: 'provider_failed' | 'validation_failed' | 'result_uncommitted' | 'user_cancelled' }): Promise<Result<RequestResult>>;
  commitAiText(owner: Owner, input: { requestId: string; text: string; allowedWeightedLength: number; payloadFingerprint: string | null; storageFingerprint: string | null; modelFingerprint: string | null }): Promise<Result<RequestResult>>;
  /**
   * Atomic dictation settlement: releases the session hold, reserves/starts/commits the real band, and commits the optional
   * rewrite in one transaction. Each text is settled from its character count and hash only; the text is never stored.
   */
  settleDictation(owner: Owner, input: DictationSettlement): Promise<Result<{ settled: true }>>;
  /** Admits a dictation session: supersedes the user's earlier unstarted sessions, then reserves this one, in one transaction. */
  beginDictationSession(owner: Owner, input: { requestId: string; quote: ActionQuote; leaseExpiresAt: string }): Promise<Result<DictationAdmission>>;
  /** Succeeds only while the session is still reserved and unexpired; a key is returned only after this succeeds. */
  confirmDictationSession(owner: Owner, input: { requestId: string }): Promise<Result<{ confirmed: true }>>;
   
  chargeChatTurn(owner: Owner, input: ChatTurnCharge): Promise<Result<{ requested: number; charged: number; replay: boolean; unbilled: number }>>;
}

export function createAiCreditLedger(client: AiCreditRpcClient): AiCreditLedger {
  async function call<T>(name: string, owner: Owner, input: unknown, schema: z.ZodType<T>, argument = 'p_input'): Promise<Result<T>> {
    let encoded: unknown;
    try {
      encoded = wire(input);
    } catch (error) {
      if (error instanceof RangeError && (error.message === 'invalid_units' || error.message === 'overflow')) {
        return { ok: false, error: error.message };
      }
      throw error;
    }
    const { data, error } = await client.rpc(name, { p_owner: owner.accountId, ...(input === undefined ? {} : { [argument]: encoded }) });
    if (error) {
      if (Object.hasOwn(errors, error.message)) return { ok: false, error: error.message as LedgerError };
      if (error.message === 'ai_credit_int64_overflow') return { ok: false, error: 'overflow' };
      throw new Error(`[ai-credits] ${name} failed: ${error.message}`);
    }
    return { ok: true, value: schema.parse(data) };
  }
  return {
    readSnapshot: (owner) => call('billing_read_snapshot', owner, undefined, snapshot),
    readRequest: (owner, input) => call('billing_read_request', owner, input, requestResultSchema),
    grantStarter: (owner, input) => call('billing_grant_starter', owner, input, grant),
    grantMission: (owner, proof) => call('billing_grant_mission', owner, proof, grant, 'p_proof'),
    applyPaidPackage: (owner, proof) => call('billing_apply_paid_package', owner, proof, grant, 'p_proof'),
    applyUpgradeDelta: (owner, input) => call('billing_apply_upgrade_delta', owner, input, grant),
    reserve: (owner, input) => call('billing_reserve', owner, input, reservation),
    reserveDispatch: (owner, input) => call('billing_reserve_dispatch', owner, input, dispatch),
    finalize: (owner, input) => call('billing_finalize', owner, input, requestResultSchema),
    cancel: (owner, input) => call('billing_cancel', owner, input, requestResultSchema),
    beginPaidRefund: (owner, input) => call('billing_begin_paid_refund', owner, input, refund),
    resolvePaidRefund: (owner, input) => call('billing_resolve_paid_refund', owner, input, refund),
    revokePaidPackage: (owner, input) => call('billing_revoke_paid_package', owner, input, grant),
    reconcile: (owner, input) => call('billing_reconcile', owner, input, z.union([requestResultSchema, grant])),
    admitSponsoredAi: (owner, input) => call('billing_admit_sponsored_ai', owner, input, admission),
    startSponsoredAi: (owner, input) => call('billing_start_sponsored_ai', owner, input, start),
    recordProviderCall: (input) => call('billing_record_provider_call', { accountId: input.accountId }, input, providerCall),
    startRequest: (owner, input) => call('billing_start_request', owner, input, start),
    failAi: (owner, input) => call('billing_fail_ai', owner, input, requestResultSchema),
    settleDictation: (owner, input) => call('billing_settle_dictation', owner, input, z.object({ settled: z.literal(true) })),
    beginDictationSession: (owner, input) => call('billing_begin_dictation_session', owner, { ...input, dispatchEvidenceRef: null },
      z.object({ admitted: z.boolean(), closed: z.array(z.object({ requestId: z.string(), createdAt: z.string() })) })),
    confirmDictationSession: (owner, input) => call('billing_confirm_dictation_session', owner, input, z.object({ confirmed: z.literal(true) })),
    chargeChatTurn: (owner, input) => call('billing_charge_chat_turn', owner, input,
      z.object({ requested: z.number(), charged: z.number(), replay: z.boolean(), unbilled: z.number() })),
    commitAiText: (owner, input) => {
      const length = weightedLength('x', input.text);
      if (!input.text.trim() || !Number.isSafeInteger(input.allowedWeightedLength)
        || input.allowedWeightedLength <= 0 || length > input.allowedWeightedLength) {
        return Promise.resolve({ ok: false, error: 'result_commit_failed' });
      }
      return call('billing_commit_ai_text', owner, { ...input, weightedLength: length }, committedRequest);
    },
  };
}
