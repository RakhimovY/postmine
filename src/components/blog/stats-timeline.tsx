'use client';

import { useRef, type CSSProperties } from 'react';
import styles from './blog.module.css';
import { MOTION } from './motion/tokens';
import { NumberTicker } from './motion/ticker';
import { useReveal } from './motion/use-reveal';

export type StatItem = {
  value: number;
  prefix?: string;
  suffix?: string;
  label: string;
  href?: string;
  /** cards: a sourced change line, e.g. "+12% vs last month". Only real data. */
  delta?: string;
  /** progress: the value that fills the bar completely. Defaults to the largest value in the block. */
  max?: number;
};
export type StatVariant = 'cards' | 'progress' | 'split';
export type TimelineItem = { date: string; title: string; href?: string };

function SourceLink({ href }: { href?: string }) {
  if (!href) return null;
  const external = /^https?:/.test(href);
  return (
    <a href={href} target={external ? '_blank' : undefined} rel={external ? 'noopener noreferrer' : undefined}>
      Source
    </a>
  );
}

/** One tile. The progress bar fills once when the tile enters view (the same trigger as the count-up). */
function StatTile({ item, variant, max }: { item: StatItem; variant: StatVariant; max: number }) {
  const ref = useRef<HTMLDivElement>(null);
  const { entered } = useReveal(ref, { threshold: MOTION.countThreshold });
  const fill = `${Math.min(100, (item.value / max) * 100)}%`;
  return (
    <div ref={ref} className={styles.stat}>
      <span className={styles.statValue}>
        <NumberTicker value={item.value} decimals={decimalsOf(item.value)} prefix={item.prefix} suffix={item.suffix} />
      </span>
      <div className={styles.statLabel}>{item.label}</div>
      {variant === 'cards' && item.delta ? <div className={styles.statDelta}>{item.delta}</div> : null}
      {variant === 'progress' ? (
        <div className={styles.statTrack} aria-hidden="true">
          <div className={styles.statFill} style={{ width: entered ? fill : '0%' }} />
        </div>
      ) : null}
      <SourceLink href={item.href} />
    </div>
  );
}

function decimalsOf(value: number) {
  return (value.toString().split('.')[1] ?? '').length;
}

/** Two numbers compared side by side, with one bar split in their proportion. Fills once on enter. */
function SplitStats({ items }: { items: [StatItem, StatItem] }) {
  const ref = useRef<HTMLDivElement>(null);
  const { entered } = useReveal(ref, { threshold: MOTION.countThreshold });
  const total = items[0].value + items[1].value;
  const left = total > 0 ? (items[0].value / total) * 100 : 50;
  return (
    <div ref={ref} className={styles.statSplit} data-blog-block="stats-split">
      {items.map((item) => (
        <div key={item.label} className={styles.statSide}>
          <span className={styles.statValue}>
            <NumberTicker value={item.value} decimals={decimalsOf(item.value)} prefix={item.prefix} suffix={item.suffix} />
          </span>
          <div className={styles.statLabel}>{item.label}</div>
          <SourceLink href={item.href} />
        </div>
      ))}
      <div className={styles.statTrack} aria-hidden="true">
        <div className={styles.statFillLeft} style={{ width: entered ? `${left}%` : '0%' }} />
      </div>
    </div>
  );
}

/**
 * Stats: a row of number tiles. `cards` (default) shows number, label and an optional sourced delta line;
 * `progress` adds a bar that fills to value/max; `split` compares exactly two numbers with one proportional bar.
 * Numbers count up once when 25% visible. Phone shows two tiles per row.
 */
export function Stats({ items, variant = 'cards' }: { items: StatItem[]; variant?: StatVariant }) {
  if (variant === 'split' && items.length === 2) return <SplitStats items={[items[0], items[1]]} />;
  const max = Math.max(...items.map((item) => item.max ?? item.value));
  const columns = Math.min(Math.max(items.length, 2), 4);
  return (
    <div className={styles.stats} style={{ '--stats-cols': columns } as CSSProperties} data-blog-block="stats" data-variant={variant}>
      {items.map((item) => (
        <StatTile key={item.label} item={item} variant={variant} max={item.max ?? max} />
      ))}
    </div>
  );
}

/** Timeline: a vertical dated list with an accent dot per item. Each item draws a connector from its dot down to the next dot, so the line starts at the first dot and ends at the last. */
export function Timeline({ items }: { items: TimelineItem[] }) {
  const root = useRef<HTMLDivElement>(null);
  const { armed, entered } = useReveal(root, { threshold: MOTION.countThreshold });
  return (
    <div ref={root} className={styles.timeline} data-blog-block="timeline" data-motion={entered ? 'in' : armed ? 'armed' : undefined}>
      <ol className={styles.timelineList}>
        {items.map((item, index) => (
          <li key={`${item.date}-${item.title}`} className={styles.timelineItem} style={{ '--i': index } as CSSProperties}>
            <span aria-hidden="true" className={styles.timelineDot} />
            <div className={styles.timelineDate}>{item.date}</div>
            <div className={styles.timelineTitle}>
              {item.title}
              {item.href ? (
                <>
                  {' '}
                  <SourceLink href={item.href} />
                </>
              ) : null}
            </div>
          </li>
        ))}
      </ol>
    </div>
  );
}
