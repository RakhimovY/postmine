


export type PlanChangeFacts = {
  status: string;
  cancelAtPeriodEnd: boolean;
  pendingUpdate: boolean;
  freePeriod: boolean;
  fromRank: number;
  toRank: number;
};

export type PlanChangeAction = 'upgrade' | 'downgrade' | 'keep';
export type PlanChangeDecision = { ok: true } | { ok: false; code: string };

/** Past-due and paused refuse every change, Keep included. Canceling refuses upgrades and downgrades (Polar would
 * refuse them with AlreadyCanceledSubscription anyway). A free period refuses upgrades only (D21). */
export function planChangeAllowed(facts: PlanChangeFacts, action: PlanChangeAction): PlanChangeDecision {
  if (facts.status === 'past_due' || facts.status === 'paused') return { ok: false, code: 'subscription_past_due' };
  if (action === 'keep') return { ok: true };
  if (facts.cancelAtPeriodEnd) return { ok: false, code: 'subscription_canceling' };
  if (action === 'upgrade' && facts.freePeriod) return { ok: false, code: 'free_period_upgrade_blocked' };
  return { ok: true };
}
