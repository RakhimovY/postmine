'use client';

import { useRef, useState, type ReactNode } from 'react';
import { useTranslations } from 'next-intl';
import { BrandMark } from '@/components/brand/logo';
import { IconGithub } from '@/components/app/icons';
import { SELF_HOST_URL } from '@/components/public/socials';
import { Check, ChevronDown, CircleHelp, Minus, X } from 'lucide-react';
import { useLive } from './use-live';
import styles from './competitor-compare.module.css';
type Mark = 'yes' | 'partial' | 'no' | 'unclear';
/** The price and the free plan are cut into a `big` and a `small` part. `note` is then a pattern over the two (the row's, or the cell's own), so the table and the phone read one text. */
type Cell = { mark?: Mark; note?: string; big?: string; small?: string };
type Row = { id: string; feature: string; hint?: string; note?: string; cells: Cell[] };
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
    <table className="lcmp-table">
      <thead>
        <tr>
          <th scope="col" className="lcmp-feature-col">{featureColumn}</th>
          {columns.map((index) => (
            <th scope="col" key={products[index]} className={index === 0 ? 'lcmp-ours' : undefined}>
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
      <tbody>
        {rows.map((row) => (
          <tr key={row.id}>
            <th scope="row" className="lcmp-feature-col">
              <span className="lcmp-feature">{row.feature}</span>
              {row.hint && <span className="lcmp-hint">{row.hint}</span>}
            </th>
            {columns.map((index) => {
              const cell = row.cells[index];
              const note = (cell.note ?? row.note)?.replace('{big}', cell.big?.replace(/<\/?accent>/g, '') ?? '').replace('{small}', cell.small ?? '');
              return (
                <td key={products[index]} className={index === 0 ? 'lcmp-ours' : undefined}>
                  {cell.mark && <MarkStatus mark={cell.mark} label={labels[cell.mark]} ours={index === 0} />}
                  {note && <span className="lcmp-note">{note}</span>}
                </td>
              );
            })}
          </tr>
        ))}
      </tbody>
    </table>
  );
}
/** What a tile says under its heading: the big and the small part when the cell is cut in two, a plain note otherwise. */
function Fact({ cell, note }: { cell: Cell; note?: string }) {
  if (!cell.big) return note ? <p className={styles.note}>{note}</p> : null;
  // In a price the number is big and the words around it are small. Elsewhere `<accent>` marks the green word.
  const [lead, amount, unit] = cell.big.split(/(≈?\$[\d.]+)/);
  const [plain, accent] = cell.big.split(/<\/?accent>/);
  return (
    <>
      <p className={styles.big}>
        {amount ? <>{lead && <small>{lead}</small>}{amount}<small>{unit}</small></> : <>{plain}{accent && <em>{accent}</em>}</>}
      </p>
      <p className={styles.note}>{cell.small}</p>
    </>
  );
}

/** The comparison on a phone: PostMine's tile against the chosen tool's. The card holds the free plan, the price and what the other tool lacks or has in part. What both have, and what nobody could confirm, fold away under it. */
function FaceOff({ products, rows, labels, pick }: { products: string[]; rows: Row[]; labels: Record<Mark, string>; pick: number }) {
  const t = useTranslations('landing.compare');
  // The loop lives in the lines alone: the card and an open fold are taller than a phone.
  const wires = useRef<HTMLDivElement>(null);
  const live = useLive(wires);
  const name = products[pick];
  const lead = ['free', 'price'].map((id) => rows.find((row) => row.id === id)!);
  const rest = (...marks: Mark[]) => rows.filter((row) => !lead.includes(row) && marks.includes(row.cells[pick].mark!));
  const folds = [
    { kind: 'both', icon: <Check size={13} strokeWidth={2.4} />, title: t('both'), who: [0, pick], list: rest('yes') },
    { kind: 'unknown', icon: <CircleHelp size={20} strokeWidth={1.8} />, title: t('unknown', { name }), lead: t('unknownLead', { name }), who: [0], list: rest('unclear') },
  ];

  return (
    <div className={styles.face} data-live={live}>
      <div className={styles.card} role="table">
        <div className={styles.heads} role="row">
          <span role="columnheader"><BrandMark size={22} loading="lazy" />{products[0]}</span>
          <i aria-hidden="true">{t('versus')}</i>
          <span role="columnheader" key={name}>{name}</span>
        </div>
        <div className={styles.grid} role="rowgroup">
          {[...lead, ...rest('partial', 'no')].map((row) => {
            const [ours, theirs] = [row.cells[0], row.cells[pick]];
            const Icon = theirs.mark && MARK_ICONS[theirs.mark];
            return (
              <div className={styles.row} role="row" key={row.id}>
                <div className={styles.cell} role="cell">
                  {ours.mark && (
                    <>
                      <span className={styles.tick} role="img" aria-label={labels[ours.mark]}><Check size={10} strokeWidth={3} /></span>
                      <p className={styles.title}>{row.feature}</p>
                    </>
                  )}
                  <Fact cell={ours} note={row.hint} />
                  {!ours.big && ours.note && <p className={styles.note}>{ours.note}</p>}
                </div>
                <div className={styles.cell} role="cell" key={name}>
                  {Icon && (
                    <p className={styles.state} data-mark={theirs.mark}>
                      {labels[theirs.mark!]}
                      <span aria-hidden="true"><Icon size={11} strokeWidth={2.4} /></span>
                    </p>
                  )}
                  <Fact cell={theirs} note={theirs.note} />
                </div>
              </div>
            );
          })}
        </div>
      </div>
      <div className={styles.wires} ref={wires} aria-hidden="true">
        <svg viewBox="0 0 100 24" preserveAspectRatio="none">
          <path d="M24.4 0V2A2.8 7 0 0 0 27.2 9H47.2A2.8 7 0 0 1 50 16V24" />
          <path d="M75.6 0V2A2.8 7 0 0 1 72.8 9H52.8A2.8 7 0 0 0 50 16V24" />
        </svg>
        <b /><b /><b />
      </div>
      {folds.map(({ kind, icon, title, lead, who, list }) => (
        <details className={styles.fold} data-kind={kind} hidden={!list.length} key={kind}>
          <summary>
            <span aria-hidden="true">{icon}</span>
            <span>{title}</span>
            <small>{list.length}</small>
            <ChevronDown size={18} aria-hidden="true" />
          </summary>
          {lead && <p className={styles.lead}>{lead}</p>}
          <ul className={styles.list}>
            {list.map((row) => (
              <li key={row.id}>
                <b>{row.feature}</b>
                {/* Beside the other tool PostMine speaks only where the row has a note of it. */}
                {who.filter((index) => index || who.length === 1 || row.cells[0].note).map((index) => <p key={index}><span>{products[index]}</span>{row.cells[index].note ?? labels.yes}</p>)}
              </li>
            ))}
          </ul>
        </details>
      ))}
    </div>
  );
}

export function CompetitorCompare() {
  const t = useTranslations('landing.compare');
  const products = t.raw('products') as string[];
  const rows = t.raw('rows') as Row[];
  const [selectedCompetitor, setSelectedCompetitor] = useState(1);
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
        <div className="lcmp-scroll">
          <ComparisonTable featureColumn={t('featureColumn')} products={products} rows={rows} labels={labels} columns={[0, selectedCompetitor]} />
        </div>
        <FaceOff products={products} rows={rows} labels={labels} pick={selectedCompetitor} />
      </div>
    </section>
  );
}
