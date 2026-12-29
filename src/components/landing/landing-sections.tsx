'use client';

import { useState } from 'react';
import { useTranslations } from 'next-intl';
import { renderCopyAccent } from './final-cta';
import { useLandingCtaState } from './landing-cta-state';
import { CardBadge, PlansScreen } from '@/components/billing/plans-screen';
import { PublicContainer } from '@/components/ui/public-container';
import { SegmentedToggle } from '@/components/ui/segmented-toggle';
import { CONTACT_EMAIL } from '@/lib/config';



/**
 * Landing body sections, research-ordered from hero through final CTA. Current pricing copy is
 * derived from reviewed donor Posts, explicit Find refresh, Main Chat quotas and documents;
 * publishing remains an explicit Main Chat action. Prices come from tiers.ts.
 */

type PlanFamily = 'free' | 'starter' | 'pro' | 'ultra';

/* Public plan choice: the app's PlansScreen in guest mode (links, never a purchase POST).
   A phone shows one whole card, picked in one line above it; the other three stay in the page, hidden by the styles.
   `start` is the card a phone opens on. The Pro tab carries the Pro card's "Most popular" badge. */
export function Pricing({ start = 'free' }: { start?: PlanFamily }) {
  const t = useTranslations('landing.pricing');
  const names = useTranslations('dashboard.billingUi');
  const [plan, setPlan] = useState<PlanFamily>(start);
  const landingCta = useLandingCtaState();
  const signedIn = landingCta?.status === 'authenticated' || landingCta?.status === 'unavailable';
  return (
    <section className="wrap lsec rbp-pricing" id="pricing" data-phone-plan={plan} aria-label={t('sectionLabel')}>
      <h2 className="pdeck-section-title" data-reveal="up">
        {t.rich('sectionTitle', {
          accent: renderCopyAccent,
        })}
      </h2>
      <SegmentedToggle<PlanFamily>
        className="rbp-plan-switch"
        ariaLabel={t('sectionLabel')}
        options={[
          { value: 'free', label: names('free.name') },
          { value: 'starter', label: names('plans.starter') },
          { value: 'pro', label: <>{names('plans.pro')} <CardBadge tone="accent">{names('mostPopular')}</CardBadge></> },
          { value: 'ultra', label: t('ultra') },
        ]}
        value={plan}
        onChange={setPlan}
        fill
      />
      <PlansScreen billing={null} snapshot={null} variant="marketing" guest={{ signedIn }} />
    </section>
  );
}

/** Message namespaces that carry an accordion FAQ: `heading`, `sub` and `items` ({ q, a }[]). */
export type FaqNamespace = 'landing.faq' | 'postAudit.faq' | 'xCircle.faq';

/* --- Landing FAQ: the shared accordion over landing.faq (also the JSON-LD FAQPage source). --- */
export function Faq() {
  return <FaqAccordion namespace="landing.faq" id="faq" />;
}

/* --- FAQ accordion, reactbits-style two columns (truthful copy; each page's FAQPage JSON-LD
   reads the SAME `items` of its namespace). Left: sticky kicker + big heading + sub.
   Right: Q-numbered rows, one open at a time, grid-rows height animation
   (DESIGN.md expand/collapse default), ALL collapsed at rest (founder call
   2026-07-05: the user opens what they need). The landing passes the standard container;
   a free tool page passes `flush` because its own column already has the side padding. --- */
export function FaqAccordion({
  namespace,
  id,
  width = 'standard',
  indices,
}: {
  namespace: FaqNamespace;
  id: string;
  width?: 'standard' | 'flush';
  /** Show only these item positions of the namespace (the pricing page reuses the pricing questions). */
  indices?: number[];
}) {
  const t = useTranslations(namespace);
  const all = t.raw('items') as Array<{ q: string; a: string }>;
  const items = indices ? indices.map((i) => all[i]) : all;
  return (
    <PublicContainer as="section" width={width} className="lsec lsec-faq" id={id}>
      <div className="lfq-grid">
        <div className="lfq-head" data-reveal="up">
          <h2 className="lfq-heading">
            {t.rich('heading', { accent: renderCopyAccent })}
          </h2>
          <p className="lfq-sub">
            {t.rich('sub', { accent: renderCopyAccent, mail: (chunks) => <a className="lfq-mail" href={`mailto:${CONTACT_EMAIL}`}>{chunks}</a> })}
          </p>
        </div>
        <FaqRows items={items} />
      </div>
    </PublicContainer>
  );
}

/* --- Shared FAQ rows: numbered questions with the animated answer. The landing wraps them with its heading; the
   article passes its own questions. `reveal` adds the landing's scroll reveal, which only runs where a Reveal is mounted. --- */
export function FaqRows({ items, reveal = true }: { items: Array<{ q: string; a: string }>; reveal?: boolean }) {
  const [open, setOpen] = useState(-1);
  return (
    <div className="lfq-list" data-reveal-group={reveal || undefined}>
      {items.map((item, i) => (
        /* The reveal rides this STABLE wrapper: reveal.tsx adds .in-view
           imperatively, and React would wipe it from any element whose
           className prop changes on re-render (the is-open toggle did
           exactly that and made collapsed rows vanish). */
        <div className="lfq-rv" key={item.q} data-reveal={reveal || undefined} data-stagger-child={reveal || undefined}>
          <div className={`lfq-item${open === i ? ' is-open' : ''}`}>
            <button
              type="button"
              className="lfq-q"
              aria-expanded={open === i}
              onClick={() => setOpen(open === i ? -1 : i)}
            >
              <span className="lfq-dot" aria-hidden="true" />
              <span className="lfq-qt">{item.q}</span>
              <span className="lfq-toggle" aria-hidden="true" />
            </button>
            <div className="lfq-awrap" inert={open !== i}>
              <div className="lfq-clip">
                <p className="lfq-a">{item.a}</p>
              </div>
            </div>
          </div>
        </div>
      ))}
    </div>
  );
}
