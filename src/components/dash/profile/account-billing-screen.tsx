'use client';




import { useEffect } from 'react';
import { useFormatter, useTranslations } from 'next-intl';
import { isPaidPlan, PORTAL_HREF } from '@/components/billing/billing-state';
import { LiveKeep } from '@/components/billing/plan-action';
import { useBillingDisplay } from '@/components/billing/use-billing-display';
import { useBillingHistory } from '@/components/billing/use-billing-history';
import { catalogPlan, type CatalogPlan } from '@/components/billing/catalog';
import { formatDay, formatUsd } from '@/components/billing/billing-format';
import { TopUpTiles } from '@/components/billing/topup-packs';
import { PlanFeatureList, PlanFeatureSkeleton, PendingSwitchLine, PlanHeading, PlanTagline, ScheduledNote, type GrantedAllowances } from '@/components/billing/plan-card-parts';
import { type PlanFamily } from '@/components/billing/plan-icon';
import { dismissToast, notify } from '@/lib/toast';
import { Skeleton } from '@/components/ui/skeleton';
import { TableState } from '@/components/ui/table-state';
import { Button } from '@/components/ui/button';
import { Hint } from '@/components/ui/tooltip';
import { useDashModals } from '../dash-modals';
import { useAiCreditUnitsFormatter, useLiveCreditSnapshot, useOptionalAiCreditUsage } from '../ai-credit-usage';
import { CreditUsageRows, grantedTotal, useCreditUsage } from '../credit-usage-rows';
import styles from './account.module.css';
import billingStyles from './account-billing.module.css';
import usageStyles from '../ai-credit-usage.module.css';

export function AccountBillingScreen() {
  const t = useTranslations('dashboard.account');
  const uiT = useTranslations('dashboard.billingUi');
  const tDash = useTranslations('dashboard');
  const credits = useOptionalAiCreditUsage();
  const format = useFormatter();
  const errorT = useTranslations('appError');
  const historyErrorTitle = errorT('genericTitle');
  const history = useBillingHistory(true);
  useEffect(() => {
    if (history === null) return;
    if (history.payments === 'unavailable') notify({ type: 'error', title: historyErrorTitle, id: 'account-invoice-history' });
    else dismissToast('account-invoice-history');
  }, [history, historyErrorTitle]);
  const payments = history?.payments ?? null;
  const portalAvailable = history?.customerAvailable === true;
  const { billing, creditSnapshot, openPlans } = useDashModals();
  // The live shared balance, the sidebar pill's source (founder rules F5); unknown after a failed refresh.
  const snapshot = useLiveCreditSnapshot(creditSnapshot);
  const display = useBillingDisplay({ billing, snapshot });
  // The granted totals of the current period: the same sums the usage block prints as n/TOTAL, from the same snapshot. Unknown is null, and the row shows no number.
  const usage = useCreditUsage(snapshot);
  const formatUnits = useAiCreditUnitsFormatter();
  const granted = (total: bigint | null) => (total === null ? null : formatUnits(total));
  const allowances: GrantedAllowances = {
    credits: granted(grantedTotal(usage.ledger?.resources.ai)),
    posts: granted(grantedTotal(usage.ledger?.resources.publishing)),
    replies: granted(grantedTotal(usage.ledger?.resources.api_reply)),
  };
  // The credits left come from the same snapshot as the usage block's AI row (its available units), never from the billing display.
  const aiLeft = usage.ai?.kind === 'metered' ? formatUnits(usage.ai.availableUnits) : null;

  const portalButton = (label: string, variant: 'primary' | 'secondary' | 'linkDanger', size?: 'S') => portalAvailable
    ? <Button asChild variant={variant} size={size}><a href={PORTAL_HREF}>{label}</a></Button>
    : <Button type="button" variant={variant} size={size} disabled>{label}</Button>;

  const paid = isPaidPlan(display);
  const plan: CatalogPlan | null = display.current !== null && display.current !== 'free' && display.current !== 'legacy_advanced'
    ? catalogPlan(display.current) : null;
  const periodDate = display.periodEnd && Number.isFinite(Date.parse(display.periodEnd)) ? formatDay(format, display.periodEnd) : null;
  const planName = display.current === null ? t('subscription')
    : display.current === 'free' ? t('plans.free')
      : display.current === 'legacy_advanced' ? uiT('plans.legacy_advanced')
        : uiT(`plans.${display.current}`);
  const family: PlanFamily | null = plan ? plan.family : display.current === 'free' ? 'free' : null;
  // One short date line, for paid plans only; an active owner with no period end gets the fallback, a canceling one falls back at its note.
  const dateLine = !paid ? null
    : display.canceling ? (periodDate ? uiT('account.endsOn', { date: periodDate }) : null)
      : periodDate ? uiT('account.renewsOn', { date: periodDate }) : uiT('account.renewsAtPeriodEnd');

  return <div data-account-billing-screen className={billingStyles.screen}>

    <h2 className={styles.sectionTitle}>{t('subscription')}</h2>
    <section className={`${styles.card} ${billingStyles.planCard}`} aria-label={t('subscription')} data-plan-summary>
      <div className={billingStyles.planTitle}>
        <div className={billingStyles.titleRow}>
          {display.current === null ? <Skeleton width={160} height={16} radius={6} /> : <PlanHeading family={family} label={planName} />}
        </div>
        {display.current === null ? <Skeleton width={140} height={18} radius={6} />
          : display.canceling ? <ScheduledNote>{dateLine ?? uiT('account.endsAtPeriodEnd')}</ScheduledNote>
            : display.pastDue ? <ScheduledNote tone="error">{uiT('account.pastDue')}</ScheduledNote>
              : display.pendingChange ? <PendingSwitchLine pending={display.pendingChange} current={display.current} />
                : display.freeUntil && plan ? <time dateTime={display.freeUntil} className={billingStyles.dateLine}>{uiT(display.interval === 'yearly' ? 'cta.freeUntilYearly' : 'cta.freeUntilMonthly', { date: formatDay(format, display.freeUntil), price: formatUsd(format, display.interval === 'yearly' ? plan.yearlyUsd : plan.monthlyUsd) })}</time>
                  : dateLine ? (display.periodEnd ? <time dateTime={display.periodEnd} className={billingStyles.dateLine}>{dateLine}</time> : <span className={billingStyles.dateLine}>{dateLine}</span>)
                    : display.current === 'free' && family ? <PlanTagline family={family} /> : null}
      </div>
      <div className={billingStyles.planAction}>
        {display.current === null ? <Skeleton width={106} height={36} radius={18} />
          : display.pastDue ? (portalAvailable
            ? <Button asChild variant="primary"><a href={PORTAL_HREF}>{uiT('account.updateCard')}</a></Button>
            : <Button type="button" variant="primary" disabled>{uiT('account.updateCard')}</Button>)
            : display.current === 'legacy_advanced' ? portalButton(uiT('account.manageBilling'), 'secondary', 'S')
              : display.canceling && plan ? portalButton(uiT('cta.resumePlan', { plan: uiT(`plans.${plan.id}`) }), 'primary')
                : display.pendingChange ? <LiveKeep label={uiT('cta.keepCurrent', { plan: plan ? uiT(`plans.${plan.id}`) : planName })} variant="secondary" copy={{ unconfirmed: uiT('cta.unconfirmed'), refused: uiT('cta.refused') }} />
                  : <Button type="button" variant="primary" onClick={() => openPlans()}>{t('changePlan')}</Button>}
      </div>
      <div className={billingStyles.planRule} aria-hidden="true" />
      <div className={billingStyles.planFeatures}>
        {plan ? <PlanFeatureList plan={plan.id} ruled={false} granted={allowances} /> : display.current === 'free' ? <PlanFeatureList plan="free" ruled={false} /> : display.current === null ? <PlanFeatureSkeleton /> : null}
      </div>
      <div className={billingStyles.planUsage}>
        {display.current === null || !snapshot || !credits
          ? <>
            {[0, 1, 2].map((row) => <div key={row} className={usageStyles.balanceRow}>
              <div className={usageStyles.balanceLine}><Skeleton width={150} height={24} radius={6} /></div>
              <div className={usageStyles.balanceMeter}><Skeleton width="100%" height={4} radius={6} /></div>
            </div>)}
            <div className={usageStyles.balanceHelpSlot}><Skeleton width={150} height={36} radius={6} /></div>
          </>
          : <CreditUsageRows snapshot={snapshot} howCreditsWorkLabel={tDash('navigation.howCreditsWork')} onHowCreditsWork={() => credits.openUsage()} onUpgrade={() => openPlans()} />}
      </div>
    </section>

    <section className={`${styles.card} ${billingStyles.sectionGap}`} aria-labelledby="account-credits-title" data-credits-card>
      <div className={billingStyles.creditsGrid}>
        <div className={billingStyles.creditsText}>
          <h2 id="account-credits-title" className={billingStyles.creditsTitle}>{uiT('account.creditsTitle')}</h2>
          {display.current === null ? <Skeleton width={150} height={18} radius={6} />
            : aiLeft !== null ? <p className={billingStyles.creditsLine}>
              {paid ? uiT('account.creditsLeftMonth', { count: aiLeft }) : uiT('account.creditsLeft', { count: aiLeft })}
            </p> : null}
          {paid ? <p className={billingStyles.creditsNote}>{uiT('account.topUpNote')}</p>
            : display.current === null ? <p aria-hidden="true" className={`${billingStyles.creditsNote} ${billingStyles.ghost}`}>{uiT('account.topUpNote')}</p> : null}
        </div>
        <TopUpTiles display={display} />
      </div>
    </section>

    <h2 className={styles.sectionTitle}>{t('invoices')}</h2>
    <section className={styles.card} aria-label={t('invoices')} aria-busy={payments === null}>
      <table className={styles.invoiceTable}>
        <thead><tr><th scope="col">{t('invoiceDate')}</th><th scope="col">{t('invoiceAmount')}</th><th scope="col">{t('invoiceStatusLabel')}</th></tr></thead>
        {payments === null ? <TableState columns={3} state="loading" widths={[96, 56, 72]} />
          : payments === 'unavailable' ? <tbody><tr><td colSpan={3} className={styles.invoiceEmpty}><span role="status">{t('invoicesUnavailable')}</span></td></tr></tbody>
            : payments.length === 0 ? <TableState columns={3} state="empty">{t('noInvoices')}</TableState>
              : <tbody>{payments.map(payment => <tr key={payment.orderId}>
                <td><time dateTime={payment.createdAt}>{format.dateTime(new Date(payment.createdAt), { year: 'numeric', month: 'short', day: 'numeric' })}</time></td>
                <td>{format.number(Number(payment.totalCents) / 100, { style: 'currency', currency: payment.currency })}</td>
                <td><span className={styles.badge} data-tone={payment.status === 'paid' ? 'success' : payment.status === 'reconciliation_pending' ? 'pending' : 'neutral'}>{t(`invoiceStatus.${payment.status}`)}</span></td>
              </tr>)}</tbody>}
      </table>
      {portalAvailable ? <p className={billingStyles.invoicesLink}><a href={PORTAL_HREF}>{uiT('account.allInvoices')} →</a></p> : null}
    </section>

    <section className={`${styles.card} ${billingStyles.sectionGap}`} aria-label={uiT('account.manageTitle')} data-manage-card>
      <div className={styles.row}>
        <div className={styles.rowCopy}><strong>{uiT('account.manageTitle')}</strong><p>{uiT('account.manageHint')}</p></div>
        {portalButton(uiT('account.manageBilling'), 'secondary', 'S')}
      </div>
    </section>

    {paid && !display.canceling ? <p className={billingStyles.cancel}>
      {t('cancelHint')} {portalButton(t('cancelSubscription'), 'linkDanger')}
    </p>
      : display.current === null ? <p aria-hidden="true" className={`${billingStyles.cancel} ${billingStyles.ghost}`}>
        {t('cancelHint')} {portalButton(t('cancelSubscription'), 'linkDanger')}
      </p> : null}
  </div>;
}
