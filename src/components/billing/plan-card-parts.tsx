'use client';




import type { ReactNode } from 'react';
import { useFormatter, useTranslations } from 'next-intl';
import { Check } from 'lucide-react';
import { InfoHint } from '@/components/ui/info-hint';
import { Skeleton } from '@/components/ui/skeleton';
import { AI_CREDIT_PLAN_FACTS, FIRST_STEP_MISSION_BONUS } from '@/lib/ai-credits/plan-facts';
import { catalogPlan, type CatalogPlanId } from './catalog';
import { formatDay } from './billing-format';
import type { BillingDisplay } from './billing-state';
import { PlanIcon, type PlanFamily } from './plan-icon';
import styles from './plan-card-parts.module.css';

/** The plan heading: its icon and name, one line. */
export function PlanHeading({ id, family, label }: { id?: string; family: PlanFamily | null; label: string }) {
  return (
    <h2 id={id} className={styles.heading}>
      {family ? <PlanIcon family={family} /> : null}
      <span>{label}</span>
    </h2>
  );
}

/** One check row: the check icon, then the label with its info hint right after the text. */
export function Feature({ label, tip }: { label: string; tip?: string }) {
  const t = useTranslations('dashboard.billingUi.features');
  return (
    <li className={styles.feature}>
      <span className={styles.featureIcon} aria-hidden="true"><Check size={14} /></span>
      <span className={styles.featureText}>
        {label}
        {tip ? <InfoHint label={tip} name={t('moreAbout', { feature: label })} /> : null}
      </span>
    </li>
  );
}

/** A pending or ending line on the owner's card: the warning tone. A payment failure uses the error tone (founder round 12l). */
export function ScheduledNote({ children, tone = 'warning' }: { children: ReactNode; tone?: 'warning' | 'error' }) {
  return <p className={tone === 'error' ? styles.failure : styles.scheduled}>{children}</p>;
}

/** The scheduled change: "Switches to <Plan> on <date>", or "Switches to Yearly billing on <date>" for the same plan. */
export function PendingSwitchLine({ pending, current }: { pending: NonNullable<BillingDisplay['pendingChange']>; current: string | null }) {
  const t = useTranslations('dashboard.billingUi');
  const format = useFormatter();
  const date = formatDay(format, pending.effectiveAt);
  return <ScheduledNote>{pending.plan === current
    ? t('cta.switchesOnPeriod', { interval: t(`cadence.${pending.interval}`), date })
    : t('cta.pendingNote', { plan: t(`plans.${pending.plan}`), date })}</ScheduledNote>;
}

export type GrantedAllowances = { credits: string | null; posts: string | null; replies: string | null };
/** The one feature list every plan shows (founder round 13, item 104): the allowances (credits, posts, replies) with the plan's
 *  numbers and info hints, then the same rows on every plan: Queue, Feeds, Mentions and My Replies, Analytics, AI voice.
 *  `granted` (Account) replaces the catalog amounts with the owner's granted totals; a null total shows the row without its number. */
export function PlanFeatureList({ plan, ruled = true, granted }: { plan: CatalogPlanId | 'free'; ruled?: boolean; granted?: GrantedAllowances }) {
  const t = useTranslations('dashboard.billingUi.features');
  const format = useFormatter();
  const className = ruled ? styles.features : `${styles.features} ${styles.unruled}`;
  if (plan === 'free') {
    const facts = AI_CREDIT_PLAN_FACTS.free;
    return (
      <ul className={className}>
        <Feature
          label={t('creditsUpTo', { count: format.number(facts.credits + FIRST_STEP_MISSION_BONUS) })}
          tip={t('creditsFreeTip', { credits: format.number(facts.credits), bonus: format.number(FIRST_STEP_MISSION_BONUS) })}
        />
        <Feature label={t('posts', { count: format.number(facts.publishing) })} tip={t('postsTip')} />
        <Feature label={t('replies', { count: format.number(facts.apiReply) })} tip={t('repliesTip')} />
        <SharedFeatureRows />
      </ul>
    );
  }
  const entry = catalogPlan(plan);
  const amounts: GrantedAllowances = granted ?? { credits: format.number(entry.aiCredits), posts: format.number(entry.posts), replies: format.number(entry.apiReplies) };
  return (
    <ul className={className}>
      <Feature label={amounts.credits === null ? t('creditsMonthlyLabel') : t('creditsMonthly', { count: amounts.credits })} tip={t('creditsPaidTip')} />
      <Feature label={amounts.posts === null ? t('postsMonthlyLabel') : t('postsMonthly', { count: amounts.posts })} tip={t('postsTip')} />
      <Feature label={amounts.replies === null ? t('repliesMonthlyLabel') : t('repliesMonthly', { count: amounts.replies })} tip={t('repliesTip')} />
      <SharedFeatureRows />
    </ul>
  );
}

/** The loading feature list (review r30): the eight rows of a loaded plan, with the same classes, so the card keeps the loaded height. Allowance rows carry the 24px info box. */
export function PlanFeatureSkeleton() {
  return (
    <ul className={`${styles.features} ${styles.unruled}`} aria-hidden="true" data-plan-feature-skeleton>
      {Array.from({ length: 8 }, (_, row) => (
        <li key={row} className={styles.feature}>
          <span className={styles.featureIcon}><Skeleton width={14} height={14} radius={4} /></span>
          <span className={styles.featureText}>
            <Skeleton width="72%" height="1lh" radius={6} />
            {row < 3 ? <Skeleton width={24} height={24} radius={6} /> : null}
          </span>
        </li>
      ))}
    </ul>
  );
}

/** The rows after the allowances, the same on every plan. */
function SharedFeatureRows() {
  const t = useTranslations('dashboard.billingUi.features');
  return (
    <>
      <Feature label={t('queue')} />
      <Feature label={t('feeds')} />
      <Feature label={t('engage')} />
      <Feature label={t('analytics')} />
      <Feature label={t('voice')} />
      <Feature label={t('postStudio')} />
      <Feature label={t('product')} />
      <Feature label={t('dictation')} />
    </>
  );
}


/** The tagline under a plan's name: the production line for each paid family, Free's own line for Free. */
export function PlanTagline({ family }: { family: PlanFamily }) {
  const t = useTranslations('dashboard.billingUi');
  return <p className={styles.tagline}>{family === 'free' ? t('free.tagline') : t(`taglines.${family}`)}</p>;
}
