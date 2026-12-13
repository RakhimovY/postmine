import type { ReactNode } from 'react';
import { useDashNavigation } from '../../../src/components/dash/dash-navigation';
import { useDashModals } from '../../../src/components/dash/dash-modals';
import { useLiveCreditSnapshot } from '../../../src/components/dash/ai-credit-usage';
import { ProfileScreen } from '../../../src/components/dash/profile/profile-screen';
import { AccountTabs } from '../../../src/components/dash/profile/account-tabs';
import { AccountBillingSkeleton, AccountGeneralSkeleton } from '../../../src/components/dash/profile/account-skeleton';
import { PlansScreen } from '../../../src/components/billing/plans-screen';
import { Skeleton } from '../../../src/components/ui/skeleton';
import accountStyles from '../../../src/components/dash/profile/account.module.css';

/** General, Billing and Context stay in the panel. MCP opens on the website. */
export function AccountCanvas({ pane, children }: { pane: 'general' | 'billing' | 'context'; children: ReactNode }) {
  const navigation = useDashNavigation();
  return <div className="dash-canvas dash-canvas-secondary extension-account-canvas" data-account-canvas>
    <div className={accountStyles.frame}>
      <AccountTabs active={pane} onGeneral={() => navigation.selectAccountPane('general')}
        onBilling={() => navigation.selectAccountPane('billing')} onContext={() => navigation.selectTab('website')}
        onMcp={() => navigation.selectAccountPane('mcp')} />
      {children}
    </div>
  </div>;
}

export function AccountGeneralPage() {
  return <AccountCanvas pane="general"><ProfileScreen pane="general" /></AccountCanvas>;
}

export function AccountBillingPage() {
  return <AccountCanvas pane="billing"><ProfileScreen pane="billing" /></AccountCanvas>;
}

export function AccountGeneralLoading() {
  return <AccountCanvas pane="general"><AccountGeneralSkeleton /></AccountCanvas>;
}

export function AccountBillingLoading() {
  return <AccountCanvas pane="billing"><AccountBillingSkeleton /></AccountCanvas>;
}

/** The website's Plans page: the same PlansScreen with the Plans request (tier, interval, top-up focus) the website passes. */
export function PricingPage() {
  const { billing, creditSnapshot, plansRequest } = useDashModals();
  const liveSnapshot = useLiveCreditSnapshot(creditSnapshot);
  return <div className="dash-canvas">
    <PlansScreen billing={billing ?? null} snapshot={liveSnapshot} preferredTier={plansRequest?.preferredTier}
      preferredInterval={plansRequest?.preferredInterval} focusTopUp={plansRequest?.section === 'topup' ? plansRequest.revision : undefined} />
  </div>;
}

export function PricingLoading() {
  return <div className="dash-canvas"><Skeleton width={320} height={240} radius={12} /></div>;
}
