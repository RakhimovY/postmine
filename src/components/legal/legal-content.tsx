'use client';




import { useTranslations } from 'next-intl';
import { BillingPolicyNotice } from './billing-policy-notice';

interface LegalGroup {
  id?: string;
  t: string | null;
  items: (string | { billingPolicy: true })[];
}
interface LegalSection {
  id: string;
  h: string;
  /** Optional "Last updated" line, rendered directly under the section heading. */
  updated?: string;
  groups: LegalGroup[];
}

interface LegalContentProps {
  /** Render only the section with this id (e.g. 'privacy' | 'terms'). Omit = all. */
  only?: string;
  /** Override the H1 (standalone pages pass their SEO title). */
  title?: string;
  /** Override the lede (standalone pages pass their section-specific SEO description). */
  intro?: string;
}

export function LegalContent({ only, title, intro }: LegalContentProps = {}) {
  const t = useTranslations('legal');
  const all = t.raw('sections') as LegalSection[];
  const sections = only ? all.filter((s) => s.id === only) : all;
  const single = sections.length === 1;
  const heading = title ?? (single ? sections[0].h : t('pageTitle'));
  const lede = intro ?? t('intro');
  const updated = (s: LegalSection) => (s.updated ? <p className="doc-updated">{s.updated}</p> : null);

  return (
    <main className="doc-main" id="top">
      <div className="doc-kicker">PostMine</div>
      <h1>{heading}</h1>
      {single && updated(sections[0])}
      <p className="doc-intro">{lede}</p>

      {!single && (
        <div className="legal-toc">
          {sections.map((s) => (
            <a key={s.id} href={`#${s.id}`}>
              {s.h}
            </a>
          ))}
        </div>
      )}

      {sections.map((s) => (
        <section className="legal-sec" id={s.id} key={s.id} data-screen-label={`Legal: ${s.id}`}>
          {!single && <h2>{s.h}</h2>}
          {!single && updated(s)}
          {s.groups.map((g, gi) => (
            <div className="legal-group" id={g.id} key={g.id ?? gi}>
              {g.t ? <h3>{g.t}</h3> : null}
              <ul className={`legal-list${g.t ? '' : ' plain'}`}>
                {g.items.map((it, ii) => (
                  <li key={ii}>{typeof it === 'string' ? it : <BillingPolicyNotice />}</li>
                ))}
              </ul>
            </div>
          ))}
        </section>
      ))}
    </main>
  );
}
