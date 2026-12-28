'use client';

import { useState, type ReactNode } from 'react';
import { useTranslations } from 'next-intl';
import { BrandMark } from '@/components/brand/logo';
import { IconGithub } from '@/components/app/icons';
import { SELF_HOST_URL } from '@/components/public/socials';
import { Check, ChevronDown, CircleHelp, Minus, X } from 'lucide-react';
import cta from './cta.module.css';
import styles from './competitor-compare.module.css';
type Mark = 'yes' | 'partial' | 'no' | 'unclear';
type Cell = { mark?: Mark; note?: string };
type Row = { id: string; feature: string; hint?: string; cells: Cell[] };
const allColumns = [0, 1, 2, 3, 4] as const;

const MARK_ICONS = { yes: Check, partial: Minus, no: X, unclear: CircleHelp } as const;

function MarkStatus({ mark, label, ours }: { mark: Mark; label: string; ours: boolean }) {
  const Icon = MARK_ICONS[mark];
  return (
    <span className={styles.status}>
      <span className={`lcmp-mark lcmp-mark--${mark}${ours ? ' lcmp-mark--ours' : ''}`} aria-hidden="true">
        <Icon size={16} strokeWidth={2} />
      </span>
      <span>{label}</span>
    </span>
  );
}

function ComparisonTable({ featureColumn, products, rows, labels, columns }: {
  featureColumn: string;
  products: string[];
  rows: Row[];
  labels: Record<Mark, string>;
  columns: readonly number[];
}) {
  return (
    // The roles are spelled out because a phone lays the rows out as a grid, which drops the table semantics in some browsers.
    <table role="table" className="lcmp-table">
      <thead role="rowgroup">
        <tr role="row">
          <th scope="col" role="columnheader" className="lcmp-feature-col">{featureColumn}</th>
          {columns.map((index) => (
            <th scope="col" role="columnheader" key={products[index]} className={index === 0 ? 'lcmp-ours' : undefined}>
              {index === 0 && (
                <span className="lcmp-logo-tile">
                  <BrandMark size={28} alt={products[index]} loading="lazy" className="lcmp-logo" />
                </span>
              )}
              <span className="lcmp-product">{products[index]}</span>
            </th>
          ))}
        </tr>
      </thead>
      <tbody role="rowgroup">
        {rows.map((row) => (
          <tr role="row" key={row.id}>
            <th scope="row" role="rowheader" className="lcmp-feature-col">
              <span className="lcmp-feature">{row.feature}</span>
              {row.hint && <span className="lcmp-hint">{row.hint}</span>}
            </th>
            {columns.map((index) => {
              const cell = row.cells[index];
              return (
                <td role="cell" key={products[index]} className={index === 0 ? 'lcmp-ours' : undefined}>
                  {cell.mark && <MarkStatus mark={cell.mark} label={labels[cell.mark]} ours={index === 0} />}
                  {cell.note && <span className="lcmp-note">{cell.note}</span>}
                </td>
              );
            })}
          </tr>
        ))}
      </tbody>
    </table>
  );
}
export function CompetitorCompare() {
  const t = useTranslations('landing.compare');
  const products = t.raw('products') as string[];
  const rows = t.raw('rows') as Row[];
  const [selectedCompetitor, setSelectedCompetitor] = useState(1);
  // A phone opens with the first three rows; one button shows the rest in place. Every row stays in the page.
  const [expanded, setExpanded] = useState(false);
  const labels: Record<Mark, string> = {
    yes: t('marks.yes'),
    partial: t('marks.partial'),
    no: t('marks.no'),
    unclear: t('marks.unclear'),
  };
  const accent = (chunks: ReactNode) => <span className="rbp-copy-accent">{chunks}</span>;

  return (
    <section className="wrap lsec lcmp" id="compare" aria-labelledby="lcmp-title">
      <header className="lcmp-head rbp-section-head" data-reveal="up">
        <h2 id="lcmp-title">{t.rich('title', { accent })}</h2>
        <p>{t('sub')}</p>
      </header>

      <div className={styles.oss} data-reveal="up">
        <IconGithub size={28} className={styles.ossMark} />
        <div className={styles.ossText}>
          <h3 className={styles.ossTitle}>{t('oss.title')}</h3>
          <p className={styles.ossBody}>{t('oss.body')}</p>
        </div>
        <a className={styles.ossLink} href={SELF_HOST_URL} target="_blank" rel="noopener noreferrer">
          {t('oss.link')}
        </a>
      </div>

      <div className="lcmp-default">
        <div className="lcmp-scroll" data-reveal="up" tabIndex={0} role="region" aria-label={t('scrollLabel')}>
          <ComparisonTable featureColumn={t('featureColumn')} products={products} rows={rows} labels={labels} columns={allColumns} />
        </div>
      </div>

      <div className="lcmp-mobile-one">
        <div className="lcmp-competitor-switch" role="group" aria-label={t('chooseCompetitor')}>
          {products.slice(1).map((name, index) => (
            <button
              key={name}
              type="button"
              aria-label={name}
              aria-pressed={selectedCompetitor === index + 1}
              className={selectedCompetitor === index + 1 ? 'is-selected' : undefined}
              onClick={() => setSelectedCompetitor(index + 1)}
            >
              <span>{name}</span>
            </button>
          ))}
        </div>
        <div className="lcmp-scroll" id="lcmp-rows" data-expanded={expanded}>
          <ComparisonTable featureColumn={t('featureColumn')} products={products} rows={rows} labels={labels} columns={[0, selectedCompetitor]} />
        </div>
        <button
          type="button"
          className={`${cta.quiet} ${styles.more}`}
          aria-controls="lcmp-rows"
          aria-expanded={expanded}
          onClick={(event) => {
            // Closing takes the rows away from under the thumb: go back to the top of the table first.
            if (expanded) event.currentTarget.parentElement?.scrollIntoView({ block: 'start', behavior: 'instant' });
            setExpanded(!expanded);
          }}
        >
          {t(expanded ? 'less' : 'more')}
          <ChevronDown size={18} aria-hidden="true" />
        </button>
      </div>
    </section>
  );
}
