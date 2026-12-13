'use client';




import { useMemo } from 'react';
import { useFormatter, useTranslations } from 'next-intl';
import { MessageCircleQuestion } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { InfoHint } from '@/components/ui/info-hint';
import { snapshotSchema } from '@/lib/ai-credits/wire-schema';
import type { AiCreditSnapshot } from '@/lib/ai-credits/snapshot';
import { upgradeLabelKey, upgradeRemedy } from '@/lib/ai-credits/upgrade-remedy';
import { useAiCreditUnitsFormatter } from './ai-credit-usage';
import styles from './ai-credit-usage.module.css';

/** The period's granted total for one resource, in the units the usage row prints as n/TOTAL; null when the balance is not metered. */
export function grantedTotal(balance: { kind: string; allocations?: readonly { units: bigint }[] } | undefined): bigint | null {
  if (balance?.kind !== 'metered' || !balance.allocations) return null;
  return balance.allocations.reduce((sum, grant) => sum + grant.units, BigInt(0));
}

/** The ledger facts the balance trigger, the identity line and the usage rows read: one parse of the snapshot. */
export function useCreditUsage(snapshot: AiCreditSnapshot | null) {
  const parsed = useMemo(() => snapshotSchema.safeParse(snapshot?.ledger), [snapshot]);
  const ledger = parsed.success ? parsed.data : null;
  const ai = ledger?.resources.ai;
  const measured = Boolean(snapshot?.balance && ai?.kind === 'metered');
  const pending = ledger?.entitlement.activation === 'payment_pending' || ledger?.entitlement.activation === 'paid_activation_pending';
  const insufficient = measured && !pending && snapshot?.balance.actionAffordable === false && snapshot.balance.cause === 'insufficient';
  return { ledger, ai, measured, pending, insufficient };
}

export function CreditUsageRows({ snapshot, howCreditsWorkLabel, onHowCreditsWork, onUpgrade }: {
  snapshot: AiCreditSnapshot | null;
  howCreditsWorkLabel: string;
  onHowCreditsWork: () => void;
  onUpgrade: () => void;
}) {
  const t = useTranslations('dashboard.aiCredits');
  const accountT = useTranslations('dashboard.account');
  const formatUnits = useAiCreditUnitsFormatter();
  const format = useFormatter();
  const { ledger, pending, insufficient } = useCreditUsage(snapshot);
  const monthly = ledger?.entitlement.source === 'user_paid_v2' && ledger.entitlement.paidAccess;
  const date = (value: string | null) => value && Number.isFinite(Date.parse(value))
    ? <time dateTime={value}>{format.dateTime(new Date(value), { day: '2-digit', month: 'short', year: 'numeric' })}</time> : null;
  const monthlyRefresh = monthly ? date(ledger?.monthlyRefreshAt ?? null) : null;
  return <>
    {(['ai', 'api_reply', 'publishing'] as const).map((resource) => {
      const balance = ledger?.resources[resource];
      const label = resource === 'ai' ? t('usage.label') : t(`popover.${resource}${monthly ? 'Monthly' : ''}`);
      const total = grantedTotal(balance);
      const available = balance?.kind === 'metered' ? balance.availableUnits : null;
      const percent = available !== null && total !== null && total > BigInt(0)
        ? Number(available * BigInt(10000) / total) / 100 : 0;
      const remedy = ledger ? upgradeRemedy(ledger.entitlement.tier) : null;
      return <div key={resource} className={styles.balanceRow} role="group" aria-label={label} data-credit-resource={resource} data-credit-resource-state={balance?.kind ?? 'unknown'} data-credit-warning={resource === 'ai' && insufficient ? 'insufficient' : undefined}>
        <div className={styles.balanceLine}>
          <span>{label}</span>
          <InfoHint label={t(`popover.tips.${resource}`)} name={t('popover.about', { resource: label })} side="right" />
          <strong aria-label={balance?.kind === 'legacy_unmetered' ? t('popover.noMeteredBalance') : available === null ? t('balance.unmeasured') : undefined}>{available !== null && total !== null ? `${formatUnits(available)} / ${formatUnits(total)}` : '—'}</strong>
        </div>
        {available !== null ? <div className={styles.balanceMeter} role="progressbar" aria-label={label} aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.min(percent, 100)}><span style={{ width: `${Math.min(percent, 100)}%` }} /></div> : null}
        {balance?.kind === 'legacy_unmetered' ? <small>{t('notices.legacy_paid.title')} {date(balance.originalPeriodEnd)}</small>
          : balance?.kind === 'metered' && monthlyRefresh ? <small>{t.rich('popover.refresh', { date: () => monthlyRefresh })}</small> : null}
        {balance?.kind === 'metered' && balance.reservedUnits > BigInt(0) ? <small data-credit-held>{t('popover.reservedWork', { amount: formatUnits(balance.reservedUnits) })}</small> : null}
        {resource === 'ai' && insufficient ? <p role="status" className={styles.balanceWarning}>{t('insufficient.title')}</p> : null}
        {available === BigInt(0) && !pending && ledger ? remedy === null
          ? monthlyRefresh ? <div className={styles.balanceNextSlot}>{t.rich('popover.refills', { date: () => monthlyRefresh })}</div> : null
          : <div className={styles.balanceNextSlot}><Button type="button" variant="link" onClick={onUpgrade}>{t(ledger.entitlement.tier === 'free' ? 'popover.subscribe' : upgradeLabelKey(remedy))}</Button></div>
          : null}
      </div>;
    })}
    {pending ? <p role="status" className={styles.balancePending}>{accountT('paymentPending')}</p> : null}
    <div className={styles.balanceHelpSlot}><Button type="button" variant="ghost" className={styles.balanceHelp} onClick={onHowCreditsWork}><MessageCircleQuestion size={12} aria-hidden="true" />{howCreditsWorkLabel}</Button></div>
  </>;
}
