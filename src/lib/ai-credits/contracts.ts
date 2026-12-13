
export type Resource = 'ai' | 'publishing' | 'api_reply';
export type Bucket = 'free_lifetime' | 'paid_monthly' | 'paid_topup';
 
export const PAID_TIERS = ['starter', 'pro', 'advanced', 'ultra_4k', 'ultra_10k', 'ultra_20k', 'ultra_50k', 'ultra_100k'] as const;
export type PaidTier = (typeof PAID_TIERS)[number];
export type Tier = 'free' | PaidTier;
/** 1-based rank of a paid tier; null for every value that is not a paid tier (guest, free, unknown). */
export function billingTierRank(tier: string): number | null {
  const index = PAID_TIERS.indexOf(tier as PaidTier);
  return index < 0 ? null : index + 1;
}
/** A tier value of the one order: `free` or a paid tier. Guest is not a tier here. */
export function isTier(value: unknown): value is Tier {
  return value === 'free' || PAID_TIERS.includes(value as PaidTier);
}
export type MissionId = 'confirm_about_me' | 'prepare_first_reply' | 'create_post' | 'publish_post' | 'schedule_post' | 'add_product' | 'install_extension' | 'create_writer' | 'use_voice_input';
export type Owner = { accountId: string };
export type Period = { subscriptionId: string; startsAt: string; endsAt: string };
export type Allocation = { grantId: string; periodId: string; resource: Resource; bucket: Bucket; units: bigint };
export type LegacyPaidProof = { evidenceRef: string; orderId: string; subscriptionId: string; customerId: string; productId: string; ownerId: string; originalPeriod: Period; originalLimitsRef: string };
export type EffectiveEntitlement = {
  tier: Tier; paidAccess: boolean; source: 'user_paid_v2' | 'legacy_paid_period' | 'none';
  startsAt: string | null; endsAt: string | null; grantIds: string[]; legacyProof: LegacyPaidProof | null;
  activation: 'none' | 'payment_pending' | 'paid_activation_pending' | 'active';
  reconciliationId: string | null; autoRenew: boolean; nextTier: Tier | null;
};
export type ResourceBalance =
  | { kind: 'metered'; availableUnits: bigint; reservedUnits: bigint; spentUnits: bigint; allocations: Allocation[] }
  | { kind: 'legacy_unmetered'; available: null; quotaReserved: null; originalPeriodEnd: string; evidenceRef: string };
export type Snapshot = { asOf: string; revision: string; entitlement: EffectiveEntitlement; monthlyRefreshAt: string | null; resources: Record<Resource, ResourceBalance>; refundHold: { holdId: string; state: 'held' | 'unknown' } | null };
export type LedgerError = 'account_not_found' | 'permanent_account_required' | 'snapshot_unavailable' | 'invalid_units' | 'overflow' | 'invalid_period' | 'policy_unresolved' | 'scope_reduction_required' | 'native_class_ambiguous' | 'insufficient_balance' | 'idempotency_conflict' | 'request_not_found' | 'request_in_progress' | 'request_cancelled' | 'already_finalized' | 'result_commit_failed' | 'evidence_unavailable' | 'evidence_mismatch' | 'order_unpaid' | 'order_revoked' | 'product_unmapped' | 'legacy_consideration_mismatch' | 'legacy_exit_pending' | 'coverage_gap' | 'release_not_approved' | 'cohort_mismatch' | 'namespace_not_open' | 'home_context_lost' | 'home_revision_conflict' | 'cost_policy_unavailable' | 'refund_hold' | 'refund_ineligible' | 'refund_hold_not_found' | 'refund_resolution_conflict' | 'reconciliation_required';
export type Result<T> = { ok: true; value: T } | { ok: false; error: LedgerError; reconciliationId?: string };
export type GrantResult = { disposition: 'applied' | 'replay' | 'preserved'; grantIds: string[]; snapshotRevision: string };
export type HomeInvocation = { attemptId: string; generation: number; invocationToken: string };
export type SponsoredHomeSlot = 'reply' | 'own_1' | 'own_2' | 'own_3';
export type SponsorBinding = {
  operationReceiptId: string; admissionReceiptId: string; requestRecordId: string;
  providerCostPolicyVersion: string; slotRevision: number; requestStartId: string | null; startedAt: string | null;
  dispatchClosed: boolean; neverStartedEvidenceRef: string | null; storageFingerprint: string; modelFingerprint: string;
};
export type RequestResult = {
  disposition: 'admitted' | 'joined' | 'replay'; requestId: string;
  status: 'reserved' | 'unknown' | 'finalized' | 'released' | 'revoked';
  allocations: Allocation[]; chargedUnits: bigint; releasedUnits: bigint;
  resultRef: string | null; snapshotRevision: string | null; sponsor: SponsorBinding | null;
};
export type NativeBinding = { class: 'own_publication' | 'foreign_direct_reply'; parentId: string | null; parentOwnerRef: string | null; groupRef: string; replyOriginRef: string | null; routeRef: string; finalPayloadRef: string };
export type ActionQuote = { actionId: string; resource: Resource; costUnits: bigint; policyVersion: string; payloadFingerprint: string; native: NativeBinding | null };
export type LegacyNativeAdmission = { request: RequestResult; effectiveSource: 'legacy_paid_period'; legacyProofRef: string; nominalUnits: 1 | 15; quotaDebit: 0; allocations: []; originalPeriodEnd: string };
export type PaidOrderProof = {
  orderId: string; eventId: string; ownerId: string; customerId: string; checkoutId: string | null;
  productId: string; discountId: string | null; billingReason: 'subscription_create' | 'subscription_cycle' | 'subscription_update';
  paid: true; currency: 'usd'; subtotalAmountCents: number; discountAmountCents: number;
  netAmountCents: number; taxAmountCents: number; totalAmountCents: number; createdAt: string;
  period: Period; evidenceRef: string;
};
export type LegacyExitProof =
  | { kind: 'mapped_renewal'; originalProofRef: string; mappingRef: string; paidOrder: PaidOrderProof }
  | { kind: 'confirmed_lapse'; originalProofRef: string; subscriptionId: string; endedAt: string; providerObservedAt: string; evidenceRef: string };

export type MissionProof = { missionId: MissionId; proofRef: string; proofRevision: string; achievedAt: string; missionEpoch: 'billing_v2_launch'; evidenceKind: 'confirmed_profile' | 'prepared_reply_ai' | 'prepared_reply_manual' | 'saved_draft' | 'native_receipt' | 'schedule_plan' | 'extension_presence' | 'product_description' | 'writer_created' };
export type FinalizeProof = { kind: 'ai_result' | 'native_receipt'; evidenceRef: string; resultFingerprint: string; completedAt: string };
export type ReconciliationEvidence = { kind: 'ai_committed' | 'ai_not_committed' | 'native_confirmed_success' | 'native_confirmed_no_send' | 'provider_order' | 'provider_refund' | 'starter_lifecycle' | 'legacy_exit' | 'sponsored_never_started'; evidenceRef: string; issuer: string };
export type PaidRefundHold = { holdId: string; disposition: 'held' | 'replay'; state: 'held' | 'unknown' | 'released' | 'revoked'; firstOrderId: string; period: Period; grantIds: string[]; orderIds: string[]; deadlineInclusive: string; snapshotRevision: string };
export type RefundResolution = { holdId: string; providerRefundId: string | null; outcome: 'confirmed_refund' | 'confirmed_no_refund' | 'unknown'; evidenceRef: string; issuer: string };
export type DispatchPart = { stepId: string; requestId: string; quote: ActionQuote };
export type DispatchAdmission = { dispatchRequestId: string; parts: Array<{ stepId: string; request: RequestResult | LegacyNativeAdmission }>; snapshotRevision: string | null };
export type SponsoredAiInput = { requestId: string; homeClaimId: string; homeOperationId: string; slot: SponsoredHomeSlot; slotRevision: number; storageFingerprint: string; modelFingerprint: string; homeInvocation: HomeInvocation };
export type SponsoredAiAdmission = SponsorBinding & { disposition: 'admitted' | 'joined' | 'replay'; requestId: string; payer: 'postmine'; userDebit: 0; missionEligible: false; status: RequestResult['status']; resultRef: string | null };
export type SponsoredStart = { started: true; requestStartId: string } | { started: false; disposition: 'already_started' | 'terminal' | 'context_lost' };

