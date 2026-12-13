import type { EffectiveEntitlement } from './contracts';

/** The verified paid window is independent of subscription status and resource balances. */
export function hasEffectivePaidAccess(entitlement: EffectiveEntitlement, now: Date = new Date()): boolean {
  const clock = now.getTime();
  return entitlement.paidAccess && entitlement.source !== 'none'
    && entitlement.startsAt !== null && new Date(entitlement.startsAt).getTime() <= clock
    && entitlement.endsAt !== null && new Date(entitlement.endsAt).getTime() > clock;
}
