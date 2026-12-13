'use client';




import { useState } from 'react';
import { useFormatter, useTranslations } from 'next-intl';
import { Button } from '@/components/ui/button';
import { Hint } from '@/components/ui/tooltip';
import { planCta, type BillingDisplay, type PlanTarget } from './billing-state';
import { catalogPlan } from './catalog';
import { submitPlanChange, type PlanChangeCopy, type PlanChangeRequest } from './plan-change-submit';
import { usePromoCode } from './promo-code-field';
import { formatCaptionDay, formatUsd } from './billing-format';
import styles from './plans-screen.module.css';

/** The lines under a plan card's price (founder rounds 12m and 12n): the billed yearly total with its change date, a hybrid
 *  upgrade's two lines (the billed total, then today's prorated charge), a monthly change caption, or the plain billed total
 *  on the yearly interval. One line each; the year drops out of a date within 12 months (formatCaptionDay). A pending change
 *  shows its badge instead, so it has no caption here. */
export function PriceCaption({ display, target, firstMonth }: { display: BillingDisplay; target: PlanTarget; firstMonth: boolean }) {
  const t = useTranslations('dashboard.billingUi');
  const format = useFormatter();
  const cta = planCta(display, target);
  const when = (iso: string | null) => (iso === null ? t('cta.renewal') : formatCaptionDay(format, iso));
  const yearly = formatUsd(format, catalogPlan(target.plan).yearlyUsd);
  const lines: string[] = [];
  if (cta.kind === 'hybrid') {
    lines.push(t('cta.billedFrom', { price: yearly, date: when(cta.on) }), t('cta.hybridToday', { today: formatUsd(format, cta.todayUsd) }));
  } else if (cta.kind === 'switchToYearly' || (cta.kind === 'switchAtRenewal' && target.interval === 'yearly')) {
    lines.push(t('cta.billedFrom', { price: yearly, date: when(cta.on) }));
  } else if (cta.kind === 'switchAtRenewal') {
    lines.push(target.plan === display.current
      ? t('cta.monthlyCaption', { date: when(cta.on) })
      : t('cta.startsOnCaption', { date: when(cta.on) }));
  } else if (cta.kind === 'blocked' && cta.reason === 'availableFrom') {
    lines.push(t('cta.availableFromCaption', { date: when(cta.on ?? null) }));
  } else if (cta.kind === 'legacy') {
    lines.push(t('cta.legacyCaption'));
  } else if (firstMonth) {
    lines.push(t('card.firstMonth', { price: formatUsd(format, catalogPlan(target.plan).monthlyUsd) }));
  } else if (target.interval === 'yearly') {
    lines.push(t('card.yearlyTotal', { price: yearly }));
  } else {
    lines.push(t('card.monthlyTotal', { price: formatUsd(format, catalogPlan(target.plan).monthlyUsd) }));
  }
  return <>{lines.map((text) => <p key={text} className={styles.billing}>{text}</p>)}</>;
}

/** The hero shimmer (globals.css `.hero-url-go--shimmer`, founder rounds 10b and 11): the popular plan's enabled action. */
export const POPULAR_CTA_SHIMMER = 'hero-url-go--shimmer';

 
export type PlanCtaLive = { busy: boolean; onSubmit: (target: PlanTarget, kind: 'checkout' | 'change') => void };



export function PlanCtaButton({ target, display, live, configured }: { target: PlanTarget; display: BillingDisplay; live?: PlanCtaLive; configured: boolean | null }) {
  const t = useTranslations('dashboard.billingUi');
  const cta = planCta(display, target);
  // A canceling or past-due owner's other cards keep the plan's normal label, disabled and quiet, with no reason: the current card says why (spec 4.2).
  const shown = cta.kind === 'blocked' && cta.reason !== 'availableFrom' ? planCta({ ...display, canceling: false, pastDue: false, pendingChange: null }, target) : cta;

  const plan = t(`plans.${target.plan}`);
  let label: string;
  switch (shown.kind) {
    case 'legacy': label = t('cta.legacy'); break;
    case 'current': label = t('cta.current'); break;
    case 'buy': label = t('cta.buy', { plan }); break;
    // Resolved unknown (founder rules F3 ii): the buy label, never a skeleton CTA.
    case 'unknown': label = t('cta.buy', { plan }); break;
    case 'upgrade': label = t('cta.upgrade'); break;
    case 'switchAtRenewal': label = target.plan === display.current ? t('cta.switchToMonthly') : t('cta.switchToPlan', { plan }); break;
    case 'switchToYearly': label = t('cta.switchToYearly'); break;
    case 'hybrid': label = t('cta.upgrade'); break;
    case 'pending': label = t('cta.scheduled'); break;
    case 'blocked': label = t('cta.availableFrom'); break;
  }
  const quiet = cta.kind === 'current' || cta.kind === 'blocked' || cta.kind === 'legacy' || cta.kind === 'pending';
  // Keyed on the real state, never the displayed fallback: a canceling or past-due owner's other cards stay disabled.
   
  const wirable = live !== undefined && (target.interval === 'monthly'
    ? configured && (cta.kind === 'buy' || cta.kind === 'upgrade' || cta.kind === 'switchAtRenewal')
    : cta.kind === 'buy' || cta.kind === 'upgrade' || cta.kind === 'hybrid' || cta.kind === 'switchToYearly');
  if (wirable) {
    const kind = cta.kind === 'buy' ? 'checkout' : 'change';
    return (
      <Button type="button" variant="plan" disabled={live.busy} notAllowed={live.busy} onClick={() => live.onSubmit(target, kind)}>
        {label}
      </Button>
    );
  }
  const button = (
    <Button type="button" variant={quiet ? 'planQuiet' : 'plan'} disabled notAllowed={!quiet}>
      {label}
    </Button>
  );
  return quiet || (target.interval === 'monthly' && configured === null) ? button : <Hint label={t('cta.comingSoon')}>{button}</Hint>;
}



export function LivePlanCta({ target, display, copy, promoCode, configured }: {
  target: PlanTarget; display: BillingDisplay; copy: PlanChangeCopy; promoCode: string | null; configured: boolean | null;
}) {
  const [busy, setBusy] = useState(false);
  const [, setApplied] = usePromoCode();
  const onSubmit = (plan: PlanTarget, kind: 'checkout' | 'change') => {
    const code = kind === 'checkout' && plan.interval === 'monthly' ? promoCode : null;
    const request: PlanChangeRequest = {
      kind, plan: plan.plan,
      ...(plan.interval === 'yearly' ? { interval: 'year' as const } : {}),
      ...(code ? { promoCode: code } : {}),
    };
    setBusy(true);
    void submitPlanChange(request, copy)
      .then((outcome) => { if (outcome === 'redirected' && code) setApplied(null); })
      .finally(() => setBusy(false));
  };
  return <PlanCtaButton target={target} display={display} live={{ busy, onSubmit }} configured={configured} />;
}

 
export function LiveKeep({ label, copy, variant = 'planQuiet' }: { label: string; copy: { unconfirmed: string; refused: string }; variant?: 'planQuiet' | 'secondary' }) {
  const [busy, setBusy] = useState(false);
  const onClick = () => {
    setBusy(true);
    void submitPlanChange({ kind: 'keep' }, copy).finally(() => setBusy(false));
  };
  return <Button type="button" variant={variant} disabled={busy} notAllowed={busy} onClick={onClick}>{label}</Button>;
}
