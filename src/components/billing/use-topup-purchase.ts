'use client';




import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { useFormatter, useTranslations } from 'next-intl';
import { notify } from '@/lib/toast';
import { useRouter } from 'next/navigation';
import { useOptionalDashModals } from '@/components/dash/dash-modals';
import { formatDay } from './billing-format';
import { leaveToCheckout } from './leave-site';
import { deriveBillingDisplay, isPaidPlan, type BillingSnapshot } from './billing-state';
import { isCatalogPlanId } from './catalog';

export type TopUpPack = 400 | 1000 | 2000;
export type TopUpReturnState = { kind: 'cancelled' };
type TopUpStatus = { kind: 'granted'; credits: number } | { kind: 'refunded' } | { kind: 'confirming' };

const CONFIRM_POLL_MS = 2_000;
const CONFIRM_WINDOW_MS = 60_000;

type ErrorKey = 'requiresPaid' | 'pastDue' | 'unresolved' | 'unavailable' | 'generic';

function errorKey(status: number, body: unknown): ErrorKey {
  const code = typeof body === 'object' && body !== null && 'error' in body ? body.error : null;
  if (code === 'topup_requires_paid') return 'requiresPaid';
  if (code === 'subscription_past_due') return 'pastDue';
  if (code === 'subscription_unresolved') return 'unresolved';
  if (status === 502 || status === 503) return 'unavailable';
  return 'generic';
}

/** One purchase request at a time: while it is in flight every top-up tile is disabled by the caller. */
export function useTopUpPurchase(): { start: (pack: TopUpPack) => Promise<'redirecting' | 'failed'>; inFlight: boolean } {
  const t = useTranslations('dashboard.billingUi.topUp.error');
  const busy = useRef(false);
  const [inFlight, setInFlight] = useState(false);
  const start = useCallback(async (pack: TopUpPack): Promise<'redirecting' | 'failed'> => {
    if (busy.current) return 'failed';
    busy.current = true;
    setInFlight(true);
    const fail = (title: string) => {
      notify({ type: 'error', title });
      busy.current = false;
      setInFlight(false);
      return 'failed' as const;
    };
    let response: Response;
    try {
      response = await fetch('/api/checkout/topup', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ pack }), cache: 'no-store',
      });
    } catch {
      return fail(t('generic'));
    }
    const body: unknown = await response.json().catch(() => null);
    if (response.ok && typeof body === 'object' && body !== null && 'url' in body && typeof body.url === 'string') {
      leaveToCheckout(body.url);
      // The website leaves this page; the extension panel stays open, so the purchase controls are released here.
      busy.current = false;
      setInFlight(false);
      return 'redirecting';
    }
    return fail(t(errorKey(response.status, body)));
  }, [t]);
  return { start, inFlight };
}

function toReturnState(body: unknown): TopUpStatus {
  if (typeof body !== 'object' || body === null || !('state' in body)) return { kind: 'confirming' };
  if (body.state === 'granted' && 'credits' in body && typeof body.credits === 'number') {
    return { kind: 'granted', credits: body.credits };
  }
  if (body.state === 'refunded') return { kind: 'refunded' };
  return { kind: 'confirming' };
}

/** A failed read stays payment-neutral: it never claims payment was received. */
async function readTopUpStatus(checkoutId: string): Promise<TopUpStatus> {
  try {
    const response = await fetch(`/api/checkout/topup?checkout_id=${encodeURIComponent(checkoutId)}`, { cache: 'no-store' });
    if (!response.ok) return { kind: 'confirming' };
    return toReturnState(await response.json());
  } catch {
    return { kind: 'confirming' };
  }
}

/** Top-up purchases whose confirmation loop is running, by checkout id: one loop per purchase, however often the page mounts. */
const confirming = new Set<string>();

/**
 * Reads `topup` and `checkout_id` from the URL on mount. A success return raises ONE persistent loading toast (the same id on
 * every raise) and re-reads the owner-scoped status every 2 s; the toast then becomes the granted or refunded toast, or a neutral
 * info toast after 60 s. The loop is app-wide, not tied to this page: the toast host is global, so the purchase still resolves if
 * the owner leaves. `dismiss` hides the cancel note and removes both parameters with history.replaceState.
 */
export function useTopUpReturn(): { state: TopUpReturnState | null; dismiss: () => void } {
  const t = useTranslations('dashboard.billingUi.topUp.return');
  const router = useRouter();
  const format = useFormatter();
  const search = useSyncExternalStore(() => () => undefined, () => window.location.search, () => '');
  // replaceState does not re-render, so a dismissal is held in state: the note hides at once, whatever the URL snapshot says.
  const [dismissed, setDismissed] = useState(false);
  const params = new URLSearchParams(search);
  const topUp = params.get('topup');
  const checkoutId = topUp === 'success' ? params.get('checkout_id') : null;

  useEffect(() => {
    if (!checkoutId || confirming.has(checkoutId)) return;
    confirming.add(checkoutId);
    const id = `topup-confirm:${checkoutId}`;
    const stopAt = Date.now() + CONFIRM_WINDOW_MS;
    notify({ type: 'loading', id, title: t('confirming'), duration: Infinity });
    router.replace(urlWithoutParams(TOP_UP_PARAMS));
    const poll = () => {
      void readTopUpStatus(checkoutId).then((next) => {
        if (next.kind === 'granted') {
          confirming.delete(checkoutId);
          notify({ type: 'success', id, title: t('granted', { credits: format.number(next.credits) }) });
        } else if (next.kind === 'refunded') {
          confirming.delete(checkoutId);
          notify({ type: 'info', id, title: t('refunded') });
        } else if (Date.now() < stopAt) {
          setTimeout(poll, CONFIRM_POLL_MS);
        } else {
          confirming.delete(checkoutId);
          notify({ type: 'info', id, title: t('stillConfirming') });
        }
      });
    };
    poll();
  }, [checkoutId, router, t, format]);

  const dismiss = useCallback(() => {
    const url = new URL(window.location.href);
    url.searchParams.delete('topup');
    url.searchParams.delete('checkout_id');
    window.history.replaceState(window.history.state, '', url.toString());
    setDismissed(true);
  }, []);

  if (dismissed) return { state: null, dismiss };
  if (topUp === 'cancel') return { state: { kind: 'cancelled' }, dismiss };
  return { state: null, dismiss };
}

const TOP_UP_PARAMS = ['topup', 'checkout_id'] as const;
const PLAN_TOAST_ID = 'plan-return';
const PLAN_POLL_MS = 2_000;
const PLAN_WINDOW_MS = 60_000;

/** The current URL without the named parameters, for router.replace (no history entry). */
function urlWithoutParams(names: readonly string[]): string {
  const url = new URL(window.location.href);
  for (const name of names) url.searchParams.delete(name);
  return `${url.pathname}${url.search}${url.hash}`;
}

/** What a plan return compares: the current plan, its interval and any scheduled change, as the billing prop shows them. */
function billingSignature(billing: BillingSnapshot | null): string {
  if (billing === null) return 'none';
  const display = deriveBillingDisplay({ billing, snapshot: null });
  const pending = display.pendingChange;
  return [display.current ?? '', display.interval, pending ? `${pending.plan}/${pending.interval}/${pending.effectiveAt}` : ''].join('|');
}

/**
 * A plan checkout return (`success=1`, from the plan checkout and the plan-change return). The parameter is stripped with
 * router.replace before anything else, one persistent loading toast is raised, and router.refresh() runs every 2 s for 60 s.
 * The final toast needs a change from the billing snapshot captured when the return is handled: a scheduled change, or a new current plan. A neutral info toast follows the window.
 */
export function usePlanReturn(): void {
  const router = useRouter();
  const t = useTranslations('dashboard.billingUi.planReturn');
  const tPlan = useTranslations('dashboard.billingUi');
  const format = useFormatter();
  const billing = useOptionalDashModals()?.billing ?? null;
  const baseline = useRef('none');
  const signature = billingSignature(billing);
  const started = useRef(false);
  const watch = useRef<number | null>(null);

  useEffect(() => {
    if (started.current || new URLSearchParams(window.location.search).get('success') !== '1') return;
    started.current = true;
    baseline.current = signature;
    router.replace(urlWithoutParams(['success']));
    notify({ type: 'loading', id: PLAN_TOAST_ID, title: t('confirming'), duration: Infinity });
    const stopAt = Date.now() + PLAN_WINDOW_MS;
    const timer = window.setInterval(() => {
      if (Date.now() < stopAt) {
        router.refresh();
        return;
      }
      window.clearInterval(timer);
      watch.current = null;
      notify({ type: 'info', id: PLAN_TOAST_ID, title: t('stillConfirming') });
    }, PLAN_POLL_MS);
    watch.current = timer;
  }, [router, signature, t]);

  useEffect(() => {
    if (watch.current === null || billing === null || signature === baseline.current) return;
    const display = deriveBillingDisplay({ billing, snapshot: null });
    const current = display.current;
    let title: string | null = null;
    if (display.pendingChange) {
      const pending = display.pendingChange;
      title = t('scheduled', { plan: tPlan(`plans.${pending.plan}`), date: formatDay(format, pending.effectiveAt) });
    } else if (current !== null && isCatalogPlanId(current) && isPaidPlan(display)) {
      const plan = tPlan(`plans.${current}`);
      title = display.interval === 'yearly' ? t('currentYearly', { plan }) : t('current', { plan });
    }
    if (title === null) return;
    window.clearInterval(watch.current);
    watch.current = null;
    notify({ type: 'success', id: PLAN_TOAST_ID, title });
  }, [billing, signature, format, t, tPlan]);
}
