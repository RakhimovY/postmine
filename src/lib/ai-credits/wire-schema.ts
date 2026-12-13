import { z } from 'zod';
import { INT64_MAX } from './arithmetic';
import { PAID_TIERS } from './contracts';

export const unitsSchema = z.string().regex(/^(0|[1-9]\d*)$/).transform((value, ctx) => {
  const parsed = BigInt(value);
  if (parsed > INT64_MAX) {
    ctx.addIssue({ code: 'custom', message: 'overflow' });
    return z.NEVER;
  }
  return parsed;
});
export const allocationSchema = z.object({
  grantId: z.string().uuid(), periodId: z.string().uuid(),
  resource: z.enum(['ai', 'publishing', 'api_reply']), bucket: z.enum(['free_lifetime', 'paid_monthly', 'paid_topup']),
  units: unitsSchema,
});
export const periodSchema = z.object({ subscriptionId: z.string().min(1), startsAt: z.string(), endsAt: z.string() });
const legacyProof = z.object({
  evidenceRef: z.string().min(1), orderId: z.string().min(1), subscriptionId: z.string().min(1),
  customerId: z.string().min(1), productId: z.string().min(1), ownerId: z.string().uuid(),
  originalPeriod: periodSchema, originalLimitsRef: z.string().min(1),
});
const entitlement = z.object({
  tier: z.enum(['free', ...PAID_TIERS]), paidAccess: z.boolean(),
  source: z.enum(['user_paid_v2', 'legacy_paid_period', 'none']),
  startsAt: z.string().nullable(), endsAt: z.string().nullable(),
  grantIds: z.array(z.string().uuid()), legacyProof: legacyProof.nullable(),
  activation: z.enum(['none', 'payment_pending', 'paid_activation_pending', 'active']),
  reconciliationId: z.string().nullable(), autoRenew: z.boolean(), nextTier: z.enum(['free', ...PAID_TIERS]).nullable(),
});
const balance = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('metered'), availableUnits: unitsSchema, reservedUnits: unitsSchema,
    spentUnits: unitsSchema, allocations: z.array(allocationSchema) }),
  z.object({ kind: z.literal('legacy_unmetered'), available: z.null(), quotaReserved: z.null(),
    originalPeriodEnd: z.string(), evidenceRef: z.string().min(1) }),
]);
export const snapshotSchema = z.object({
  asOf: z.string(), revision: z.string().min(1), entitlement,
  monthlyRefreshAt: z.string().nullable(), resources: z.object({ ai: balance, publishing: balance, api_reply: balance }),
  refundHold: z.object({ holdId: z.string(), state: z.enum(['held', 'unknown']) }).nullable(),
});
