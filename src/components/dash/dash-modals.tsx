'use client';




import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import { useTranslations } from 'next-intl';
import { notify } from '@/lib/toast';
import type { BillingSnapshot } from '@/components/billing/billing-state';
import { isCatalogPlanId, type CatalogPlanId, type Interval } from '@/components/billing/catalog';
import type { AiCreditSnapshot } from '@/lib/ai-credits/snapshot';

/** The latest Plans navigation intent; `pending` until the Shell acknowledges that revision. */
export interface PlansRequest {
  readonly revision: number;
  /** Guest or checkout intent: focus that plan's action once. */
  readonly preferredTier?: CatalogPlanId;
  /** The billing interval of the guest intent: highlights that cadence, never submits. */
  readonly preferredInterval?: Interval;
  /** Scroll target inside the Plans page: the top-up block (Home low-credit banner). */
  readonly section?: 'topup';
  readonly pending: boolean;
}

interface DashModalsValue {
  /** Open the Plans page. `section: 'topup'` scrolls to the top-up block. */
  openPlans: (section?: 'topup') => void;
  readonly billing?: Readonly<BillingSnapshot> | null;
  readonly creditSnapshot?: Readonly<AiCreditSnapshot> | null;
  readonly plansRequest: PlansRequest | null;
  acknowledgePlansRequest: (revision: number) => void;
}

const DashModalsContext = createContext<DashModalsValue | null>(null);

/** The billing host from any descendant of DashModalsProvider. */
export function useDashModals(): DashModalsValue {
  const ctx = useContext(DashModalsContext);
  if (!ctx) {
    throw new Error('useDashModals must be used within a DashModalsProvider');
  }
  return ctx;
}

/** The billing host when it is mounted above, else null (surfaces that may render outside the dashboard). */
export function useOptionalDashModals(): DashModalsValue | null {
  return useContext(DashModalsContext);
}

export function DashModalsProvider({
  billing,
  creditSnapshot = null,
  children,
}: {
  billing: BillingSnapshot | null;
  creditSnapshot?: AiCreditSnapshot | null;
  children: ReactNode;
}) {
  const [checkoutIntent] = useState<{ plan: CatalogPlanId; interval: Interval } | null>(() => {
    if (typeof window === 'undefined') return null;
    const params = new URLSearchParams(window.location.search);
    const values = params.getAll('checkout');
    const plan = values[0];
    if (values.length !== 1 || plan === undefined || !isCatalogPlanId(plan)) return null;
    return { plan, interval: params.get('interval') === 'yearly' ? 'yearly' : 'monthly' };
  });
  const [plansRequest, setPlansRequest] = useState<PlansRequest | null>(() =>
    checkoutIntent
      ? { revision: 1, preferredTier: checkoutIntent.plan, preferredInterval: checkoutIntent.interval, pending: true }
      : null,
  );
  const t = useTranslations('dashboard.account');

  // Consume intent and return markers once, without granting or submitting a purchase.
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const params = new URLSearchParams(window.location.search);
    const hasSuccess = params.get('success') === '1';
    if (!hasSuccess && !checkoutIntent) return;
    if (hasSuccess) notify({ type: 'info', title: t('paymentPending') });
    if (hasSuccess) params.delete('success');
    if (checkoutIntent) {
      params.delete('checkout');
      params.delete('interval');
    }
    const qs = params.toString();
    window.history.replaceState(
      null,
      '',
      window.location.pathname + (qs ? `?${qs}` : '') + window.location.hash,
    );
  }, [t, checkoutIntent]);

  const openPlans = useCallback((section?: 'topup') => {
    setPlansRequest((previous) => ({ revision: (previous?.revision ?? 0) + 1, section, pending: true }));
  }, []);

  const acknowledgePlansRequest = useCallback((revision: number) => {
    setPlansRequest((current) => current?.revision === revision && current.pending
      ? { ...current, pending: false } : current);
  }, []);

  const value = useMemo(() => ({
    openPlans, billing, creditSnapshot, plansRequest, acknowledgePlansRequest,
  }), [openPlans, billing, creditSnapshot, plansRequest, acknowledgePlansRequest]);

  return <DashModalsContext.Provider value={value}>{children}</DashModalsContext.Provider>;
}
