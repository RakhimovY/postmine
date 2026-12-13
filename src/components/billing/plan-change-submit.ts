import { notify } from '@/lib/toast';
import { leaveToCheckout, refreshBillingPage } from './leave-site';

/** One plan action. `checkout` starts a purchase; `change` sets the target plan; `keep` clears a pending change. */
export type PlanChangeRequest =
  | { kind: 'checkout'; plan: string; interval?: 'year'; promoCode?: string }
  | { kind: 'change'; plan: string; interval?: 'year' }
  | { kind: 'keep' };

export type PlanChangeOutcome = 'redirected' | 'changed' | 'unconfirmed' | 'refused';

 
export type PlanChangeCopy = {
  unconfirmed: string; refused: string; promoInvalid?: string; promoUnavailable?: string; checkoutInProgress?: string; billingConflict?: string;
};



export async function submitPlanChange(request: PlanChangeRequest, copy: PlanChangeCopy): Promise<PlanChangeOutcome> {
  const url = request.kind === 'checkout' ? '/api/checkout' : '/api/checkout/change';
  const body = request.kind === 'keep' ? { keep: true }
    : { plan: request.plan, ...(request.interval === 'year' ? { interval: 'year' } : {}),
      ...(request.kind === 'checkout' && request.promoCode ? { promoCode: request.promoCode } : {}) };
  let response: Response;
  try {
    response = await fetch(url, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
  } catch {
    // A rejected fetch (network loss) is an unknown outcome, the same as a 502: the request may have reached the server.
    notify({ type: 'error', title: copy.unconfirmed });
    return 'unconfirmed';
  }
  if (response.status === 502) {
    notify({ type: 'error', title: copy.unconfirmed });
    return 'unconfirmed';
  }
  if (!response.ok) {
    const failure: unknown = await response.json().catch(() => null);
    const disposition = typeof failure === 'object' && failure !== null && 'disposition' in failure ? failure.disposition : undefined;
    const error = typeof failure === 'object' && failure !== null && 'error' in failure ? failure.error : undefined;
    if (disposition === 'already_subscribed') {
      refreshBillingPage();
      return 'changed';
    }
    const title = error === 'promo_code_invalid' && copy.promoInvalid ? copy.promoInvalid
      : error === 'promo_code_unavailable' && copy.promoUnavailable ? copy.promoUnavailable
      : error === 'billing_customer_conflict' && copy.billingConflict ? copy.billingConflict : copy.refused;
     
    const description = error === 'checkout_in_progress' ? copy.checkoutInProgress : undefined;
    notify({ type: 'error', title, description });
    return 'refused';
  }
  const result = (await response.json()) as { url?: string };
  if (request.kind === 'checkout' && typeof result.url === 'string') {
    leaveToCheckout(result.url);
    return 'redirected';
  }
  refreshBillingPage();
  return 'changed';
}
