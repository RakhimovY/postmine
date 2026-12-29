'use client';




import type { ReactNode } from 'react';
import { useEffect, useRef, useState } from 'react';
import { useFormatter, useTranslations } from 'next-intl';
import type { AiCreditSnapshot } from '@/lib/ai-credits/snapshot';
import { Button } from '@/components/ui/button';
import { SegmentedToggle } from '@/components/ui/segmented-toggle';
import { Slider } from '@/components/ui/slider';
import { Link } from '@/i18n/navigation';
import { loginThenCheckoutHref } from '@/components/public/checkout-cta';
import {
  catalogPlan, monthlyEquivalent, PLAN_RANK, ULTRA_STEP_LABELS, ULTRA_STEPS,
  type CatalogPlanId, type Interval,
} from './catalog';
import { PORTAL_HREF, deriveBillingDisplay, monthlySlotConfigured, type BillingDisplay, type BillingSnapshot, type PromoOffer } from './billing-state';
import { formatCaptionDay, formatDay, formatUsd } from './billing-format';
import { LiveKeep, LivePlanCta, POPULAR_CTA_SHIMMER, PriceCaption } from './plan-action';
import { PromoChip, PromoCodeLink, usePromoCode } from './promo-code-field';
import { PlanFeatureList, PlanHeading, PlanTagline, ScheduledNote } from './plan-card-parts';
import { TopUpTiles } from './topup-packs';
import { useTopUpReturn } from './use-topup-purchase';
import { useBillingDisplay } from './use-billing-display';
import { useBillingHistory } from './use-billing-history';
import styles from './plans-screen.module.css';

function isUltraStep(plan: string | null | undefined): plan is CatalogPlanId {
  return plan != null && plan.startsWith('ultra_');
}

/** Whole-percent discount of `price` against `reference` (50 for 14.5 against 29). */
function discountPercent(reference: number, price: number): number {
  return Math.round((1 - price / reference) * 100);
}

/** Public landing CTA: links only, never a purchase POST. Signed-in visitors open the in-app Plans page. */
function MarketingCta({ plan, interval, signedIn, className }: { plan: CatalogPlanId; interval: Interval; signedIn: boolean; className?: string }) {
  const t = useTranslations('dashboard.billingUi');
  const href = signedIn ? '/dashboard?view=plans' : loginThenCheckoutHref(plan, interval);
  return (
    <Button asChild variant="plan" className={className}>
      <Link href={href} prefetch={false}>
        {signedIn ? t('cta.openPlans') : t('cta.buy', { plan: t(`plans.${plan}`) })}
        <span aria-hidden="true"> →</span>
      </Link>
    </Button>
  );
}

/** Whether a promo offer prices this card: the monthly view only, and Pro monthly for a Pro-only code. */
function offerApplies(offer: PromoOffer | null, plan: CatalogPlanId, cadence: Interval): offer is PromoOffer {
  return offer !== null && cadence === 'monthly' && offer.plans.includes(plan);
}

/** The public guest deck (the landing): one display for every visitor and every stand state. */
const PUBLIC_GUEST_DISPLAY = deriveBillingDisplay({ billing: null, snapshot: null, guest: true });

function PriceBlock({ plan, cadence, introEligible, offer }: {
  plan: CatalogPlanId;
  cadence: Interval;
  introEligible: boolean;
  /** The promo offer: the stored applied code, else the stand's promo outcome (none for real owners). Its price replaces the intro line on the cards it covers. */
  offer: PromoOffer | null;
}) {
  const t = useTranslations('dashboard.billingUi');
  const format = useFormatter();
  const entry = catalogPlan(plan);
  if (offerApplies(offer, plan, cadence)) {
    const price = (entry.monthlyUsd * (100 - offer.percent)) / 100;
    return (
      <div className={styles.price} data-price="promo">
        <div className={styles.priceRow}>
          <strong className={styles.amount}>{formatUsd(format, price)}</strong>
          <small>{t('card.perMonth')}</small>
          <s className={styles.was}>{formatUsd(format, entry.monthlyUsd)}</s>
          <span className={styles.discount}>{t('card.discount', { percent: format.number(offer.percent) })}</span>
        </div>
      </div>
    );
  }
  if (cadence === 'yearly') {
    const perMonth = monthlyEquivalent(entry.yearlyUsd);
    return (
      <div className={styles.price} data-price="yearly">
        <div className={styles.priceRow}>
          <strong className={styles.amount}>{formatUsd(format, perMonth)}</strong>
          <small>{t('card.perMonth')}</small>
          <s className={styles.was}>{formatUsd(format, entry.monthlyUsd)}</s>
          <span className={styles.discount}>
            {t('card.discount', { percent: format.number(discountPercent(entry.monthlyUsd, perMonth)) })}
          </span>
        </div>
      </div>
    );
  }
  if (introEligible) {
    return (
      <div className={styles.price} data-price="intro">
        <div className={styles.priceRow}>
          <strong className={styles.amount}>{formatUsd(format, entry.introUsd)}</strong>
          <small>{t('card.perMonth')}</small>
          <s className={styles.was}>{formatUsd(format, entry.monthlyUsd)}</s>
          <span className={styles.discount}>
            {t('card.discount', { percent: format.number(discountPercent(entry.monthlyUsd, entry.introUsd)) })}
          </span>
        </div>
      </div>
    );
  }
  return (
    <div className={styles.price} data-price="monthly">
      <div className={styles.priceRow}>
        <strong className={styles.amount}>{formatUsd(format, entry.monthlyUsd)}</strong>
        <small>{t('card.perMonth')}</small>
      </div>
    </div>
  );
}

/** The card's top badge, one component for the landing and the app (founder round 12i): accent for "Current plan" and
 *  "Most popular", warning for "Starts <date>". Its position comes from the card's CSS. The landing's plan line on a phone
 *  marks its Pro tab with the same badge. */
export function CardBadge({ tone, testId, children }: { tone: 'accent' | 'warning'; testId?: 'current' | 'starts'; children: ReactNode }) {
  return (
    <span
      className={`${styles.badge} ${tone === 'accent' ? styles.badgeAccent : styles.badgeWarning}`}
      data-current-badge={testId === 'current' || undefined}
      data-starts-badge={testId === 'starts' || undefined}
    >
      {children}
    </span>
  );
}

/** The Free card: tagline, $0, its action under the price, then the shared Free feature list. Free has no action on the Plans grid
 *  except the marketing card's link; a canceling paid owner's target is Free: the quiet "Starts <date>" badge (founder round 12g). */
function FreeCard({ marketing, signedIn, current, endsOn }: {
  marketing: boolean;
  signedIn: boolean;
  current: boolean;
  /** The ISO end of a canceling paid plan. */
  endsOn: string | null;
}) {
  const t = useTranslations('dashboard.billingUi');
  const format = useFormatter();
  let action: ReactNode = null;
  if (marketing) {
    action = (
      <Button asChild variant="planQuiet">
        <Link href={signedIn ? '/dashboard' : '/login'} prefetch={false}>{signedIn ? t('free.openDashboard') : t('free.create')}</Link>
      </Button>
    );
  }
  const startsOn = endsOn !== null && Number.isFinite(Date.parse(endsOn)) ? formatDay(format, endsOn) : null;
  return (
    <section
      className={styles.card}
      data-plan-card="free"
      data-plan-row="free"
      data-current={current || undefined}
      aria-labelledby="plans-free-name"
    >
      {current ? <CardBadge tone="accent" testId="current">{t('cta.current')}</CardBadge>
        : startsOn !== null ? <CardBadge tone="warning" testId="starts">{t('cta.startsOn', { date: startsOn })}</CardBadge> : null}
      <div className={styles.cell1}><PlanHeading id="plans-free-name" family="free" label={t('free.name')} /></div>
      <div className={styles.cell2}><PlanTagline family="free" /></div>
      <div className={styles.cell3}>
        <div className={styles.price} data-price="free">
          <div className={styles.priceRow}>
            <strong className={styles.amount}>{formatUsd(format, 0)}</strong>
          </div>
          <p className={styles.billing} aria-hidden="true">{'\u00a0'}</p>
        </div>
      </div>
      <div className={styles.cell4} />
      <div className={styles.cell5}><div className={styles.action}>{action}</div></div>
      <div className={styles.cell6}><PlanFeatureList plan="free" /></div>
    </section>
  );
}

function PlanCard({ plan, cadence, display, marketing, signedIn, highlighted, offer, promoCode, portalAvailable, monthlyConfigured, slider }: {
  plan: CatalogPlanId;
  cadence: Interval;
  display: BillingDisplay;
  marketing: boolean;
  signedIn: boolean;
  /** The card a guest or checkout intent named. */
  highlighted: boolean;
  offer: PromoOffer | null;
   
  promoCode: string | null;
   
  monthlyConfigured: boolean | null;
   
  portalAvailable: boolean;
  /** The Ultra step slider, in the slot between the price and the action (empty on the other cards). */
  slider?: ReactNode;
}) {
  const t = useTranslations('dashboard.billingUi');
  const format = useFormatter();
  const entry = catalogPlan(plan);
  const planName = t(`plans.${plan}`);
  const pending = display.pendingChange;
  // The owner's plan card owns every pending, ending or failed state and its one action, in both cadences (founder round 12g).
  const owner = !marketing && display.current === plan;
  const pendingHere = pending !== null && pending.plan === plan && pending.interval === cadence && !display.canceling && !display.pastDue;
  const isCurrent = owner && display.interval === cadence;
  const currentRank = display.current !== null && display.current in PLAN_RANK ? PLAN_RANK[display.current as CatalogPlanId] : 0;
  const upgradeOverPending = !marketing && !owner && pending !== null && currentRank > 0 && PLAN_RANK[plan] > currentRank && !display.canceling && !display.pastDue;
  const periodDate = display.periodEnd ? formatDay(format, display.periodEnd) : null;
  // The "Most popular" card (Pro, not the current plan): its enabled action carries the hero shimmer (founder rounds 10b and 11).
  const popularCta = entry.family === 'pro' && !isCurrent;
  const portalAction = (label: string, variant: 'plan' | 'planQuiet') => portalAvailable
    ? <Button asChild variant={variant}><a href={PORTAL_HREF}>{label}</a></Button>
    : <Button type="button" variant={variant} disabled>{label}</Button>;
  const submitCopy = {
    unconfirmed: t('cta.unconfirmed'), refused: t('cta.refused'), checkoutInProgress: t('cta.checkoutInProgress'),
    promoInvalid: t('promo.invalid'), promoUnavailable: t('promo.unavailable'), billingConflict: t('cta.billingConflict'),
  };
  let action: ReactNode;
  if (marketing) {
    action = <MarketingCta plan={plan} interval={cadence} signedIn={signedIn} className={popularCta ? POPULAR_CTA_SHIMMER : undefined} />;
  } else if (owner && display.canceling) {
    action = portalAction(t('cta.resumePlan', { plan: planName }), 'plan');
  } else if (owner && display.pastDue) {
    action = portalAction(t('account.updateCard'), 'plan');
  } else if (owner && pending && !pendingHere) {
    action = <LiveKeep label={t('cta.keepCurrent', { plan: planName })} copy={submitCopy} />;
  } else if (isCurrent) {
    action = portalAction(t('cta.billingDetails'), 'planQuiet');
  } else {
    action = <LivePlanCta target={{ plan, interval: cadence }} display={display} copy={submitCopy} promoCode={promoCode} configured={monthlyConfigured} />;
  }
  return (
    <>
    <section
      className={styles.card}
      data-plan-card={entry.family}
      data-plan={plan}
      data-popular={entry.family === 'pro' || undefined}
      data-current={isCurrent || undefined}
      data-highlighted={highlighted || undefined}
      tabIndex={highlighted ? -1 : undefined}
      aria-labelledby={`plans-${plan}-name`}
    >
      {isCurrent ? <CardBadge tone="accent" testId="current">{t('cta.current')}</CardBadge>
        : pendingHere && pending ? <CardBadge tone="warning" testId="starts">{t('cta.startsOn', { date: formatDay(format, pending.effectiveAt) })}</CardBadge>
          : entry.family === 'pro' ? <CardBadge tone="accent">{t('mostPopular')}</CardBadge> : null}
      <div className={styles.cell1}><PlanHeading id={`plans-${plan}-name`} family={entry.family} label={planName} /></div>
      <div className={styles.cell2}><PlanTagline family={entry.family} /></div>
      <div className={styles.cell3}>
        <PriceBlock plan={plan} cadence={cadence} introEligible={marketing || display.introEligible} offer={offer} />
        {owner && pending && pending.plan === plan && pending.interval !== display.interval && !display.canceling && !display.pastDue
          ? <p className={styles.billing}>{t(pending.interval === 'yearly' ? 'cta.yearlyCaption' : 'cta.monthlyCaption', { date: formatCaptionDay(format, pending.effectiveAt) })}</p>
          : <PriceCaption display={display} target={{ plan, interval: cadence }} firstMonth={cadence === 'monthly' && (offerApplies(offer, plan, cadence) || marketing || display.introEligible)} />}
        {owner && display.canceling ? <ScheduledNote>{periodDate ? t('account.endsOn', { date: periodDate }) : t('account.endsAtPeriodEnd')}</ScheduledNote> : null}
        {owner && !display.canceling && !display.pastDue && !periodDate ? <ScheduledNote>{t('account.renewsAtPeriodEnd')}</ScheduledNote> : null}
        {owner && display.pastDue ? <ScheduledNote tone="error">{t('account.pastDue')}</ScheduledNote> : null}
        {owner && display.freeUntil && !pending && !display.canceling && !display.pastDue
          ? <p className={styles.billing}>{t(display.interval === 'yearly' ? 'cta.freeUntilYearly' : 'cta.freeUntilMonthly', { date: formatDay(format, display.freeUntil), price: formatUsd(format, display.interval === 'yearly' ? entry.yearlyUsd : entry.monthlyUsd) })}</p> : null}
      </div>
      <div className={styles.cell4}>{slider}</div>
      <div className={styles.cell5}>
        <div className={styles.action}>{action}</div>
        {upgradeOverPending ? <ScheduledNote>{t('cta.upgradeCancelsChange')}</ScheduledNote> : null}
      </div>
      <div className={styles.cell6}><PlanFeatureList plan={plan} /></div>
    </section>
  </>
  );
}

export function PlansScreen({ billing, snapshot, preferredTier, preferredInterval, focusTopUp, variant = 'app', guest }: {
  billing: BillingSnapshot | null;
  snapshot: AiCreditSnapshot | null;
  /** Checkout return or guest intent: highlight that plan and focus its card once; never submit it. */
  preferredTier?: CatalogPlanId;
  /** The billing interval of that intent: starts the toggle there. */
  preferredInterval?: Interval;
  /** A changing value scrolls the top-up block into view (the Home low-credit banner). */
  focusTopUp?: number;
  /** `app`: the dashboard Plans page. `marketing`: the public landing pricing (links, never purchases). */
  variant?: 'app' | 'marketing';
  /** Public landing: signed-out and signed-in visitors get links instead of purchase controls. */
  guest?: { signedIn: boolean };
}) {
  const t = useTranslations('dashboard.billingUi');
  const marketing = variant === 'marketing';
  const signedIn = guest?.signedIn ?? true;
  const ownerDisplay = useBillingDisplay({ billing, snapshot, guest: guest !== undefined && !guest.signedIn });
  // The landing is the public guest deck in every respect (review r29): no owner state and no stand fixture reach its cards.
  const display = marketing ? PUBLIC_GUEST_DISPLAY : ownerDisplay;
  const history = useBillingHistory(!marketing);
   
  const monthlySlot = (plan: CatalogPlanId): boolean | null => monthlySlotConfigured(history, plan);
  const portalAvailable = history?.customerAvailable === true;
  const topUpReturn = useTopUpReturn();
  const rootRef = useRef<HTMLDivElement>(null);
  const topUpRef = useRef<HTMLDivElement>(null);
  // The owner's choice wins; until one is made, the toggle and the Ultra step follow the intent, then the owner's facts.
  const [pickedCadence, setPickedCadence] = useState<Interval | null>(null);
  const [pickedStep, setPickedStep] = useState<CatalogPlanId | null>(null);
  const cadence = pickedCadence ?? preferredInterval ?? display.interval;
  const focusStep = isUltraStep(preferredTier) ? preferredTier : null;
  const step = pickedStep ?? focusStep ?? (isUltraStep(display.current) ? display.current : 'ultra_4k');
  const [applied, setApplied] = usePromoCode();

  useEffect(() => {
    if (!preferredTier) return;
    const root = rootRef.current;
    root?.querySelector<HTMLElement>(`[data-plan="${preferredTier}"]`)?.scrollIntoView?.({ block: 'center' });
    const target = root?.querySelector<HTMLElement>(`[data-plan-cta="${preferredTier}"]:not(:disabled)`)
      ?? root?.querySelector<HTMLElement>(`[data-plan="${preferredTier}"]`);
    target?.focus();
  }, [preferredTier]);
  useEffect(() => {
    if (focusTopUp !== undefined) topUpRef.current?.scrollIntoView?.({ block: 'start' });
  }, [focusTopUp]);

  // Codes are for new subscriptions on the Plans page, for Free owners only; the landing never shows the code.
  const promoAllowed = !marketing && display.current === 'free';
  const offer = promoAllowed ? applied?.offer ?? display.promoOffer : null;
  const promoCode = promoAllowed ? applied?.code ?? null : null;
  const stepIndex = Math.max(0, ULTRA_STEPS.indexOf(step));

  return (
    <div ref={rootRef} className={marketing ? `${styles.root} ${styles.marketing}` : styles.root} data-plans-screen>
      <div className={styles.toolbar}>
        <SegmentedToggle
          ariaLabel={t('cadence.label')}
          options={[
            { value: 'monthly', label: t('cadence.monthly') },
            { value: 'yearly', label: <span className={styles.yearlyLabel}>{t('cadence.yearly')}<span className={styles.saving}>{t('cadence.saving')}</span></span> },
          ]}
          value={cadence}
          onChange={setPickedCadence}
        />
      </div>
      {applied && promoAllowed && cadence === 'monthly' ? <PromoChip applied={applied} onRemove={() => setApplied(null)} /> : null}
      {display.current === 'legacy_advanced' ? (
        <section className={styles.legacy} aria-label={t('plans.legacy_advanced')} data-plan-row="legacy">
          <h2 className={styles.legacyName}>{t('plans.legacy_advanced')}</h2>
        </section>
      ) : null}
      <div className={styles.grid} data-card-rows="natural">
        <>
          <FreeCard marketing={marketing} signedIn={signedIn} current={display.current === 'free'} endsOn={display.canceling ? display.periodEnd : null} />
          <PlanCard plan="starter" cadence={cadence} display={display} marketing={marketing} signedIn={signedIn} highlighted={preferredTier === 'starter'} offer={offer} promoCode={promoCode} portalAvailable={portalAvailable} monthlyConfigured={monthlySlot('starter')} />
          <PlanCard plan="pro" cadence={cadence} display={display} marketing={marketing} signedIn={signedIn} highlighted={preferredTier === 'pro'} offer={offer} promoCode={promoCode} portalAvailable={portalAvailable} monthlyConfigured={monthlySlot('pro')} />
          <PlanCard
            plan={step}
            cadence={cadence}
            display={display}
            marketing={marketing}
            signedIn={signedIn}
            highlighted={preferredTier === step}
            offer={offer}
            promoCode={promoCode}
            portalAvailable={portalAvailable}
            monthlyConfigured={monthlySlot(step)}
            slider={<Slider
              labels={ULTRA_STEP_LABELS}
              value={stepIndex}
              onChange={(index) => setPickedStep(ULTRA_STEPS[index] ?? step)}
              ariaLabel={t('ultra.sliderLabel')}
              valueText={t(`plans.${step}`)}
            />}
          />
        </>
      </div>
      {promoAllowed ? <PromoCodeLink /> : null}
      {marketing ? null : (
        <div ref={topUpRef}>
          <section className={styles.topUp} aria-labelledby="plans-topup-title" id="plans-topup" data-topup="block">
            <h2 id="plans-topup-title" className={styles.topUpTitle}>{t('topUp.title')}</h2>
            <p className={styles.topUpNote}>{t('topUp.never')}</p>
            <TopUpTiles display={display} returnState={topUpReturn.state} onDismissReturn={topUpReturn.dismiss} />
          </section>
        </div>
      )}
    </div>
  );
}
