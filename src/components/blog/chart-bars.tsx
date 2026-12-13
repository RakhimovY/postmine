'use client';

import { useRef } from 'react';
import styles from './blog.module.css';
import { NumberTicker } from './motion/ticker';
import { MOTION } from './motion/tokens';
import { useReveal } from './motion/use-reveal';
import { TypedText } from './motion/typed-text';

export type ChartDatum = { label: string; value: number };

/** One bar row. The bar fills and the number counts up once the chart enters the viewport. */
function ChartRow({ datum, max, started }: { datum: ChartDatum; max: number; started: boolean }) {
  const percent = `${Math.max(1, (datum.value / max) * 100)}%`;
  return (
    <div className={styles.chartRow}>
      <div className={styles.chartRowHead}>
        <span>{datum.label}</span>
        <span className={styles.chartRowValue}>{started ? <NumberTicker value={datum.value} /> : datum.value.toLocaleString('en-US')}</span>
      </div>
      <div className={styles.chartTrack}>
        <div className={styles.chartFill} style={{ width: started ? percent : '0%' }} />
      </div>
    </div>
  );
}

/** Horizontal bars with count-up numbers. Values are also readable as text for screen readers. */
export function ChartBars({ title, data }: { title: string; data: ChartDatum[] }) {
  const root = useRef<HTMLElement>(null);
  const { entered } = useReveal(root, { threshold: MOTION.countThreshold });
  const max = Math.max(...data.map((datum) => datum.value));
  return (
    <figure ref={root} className={styles.chart} data-blog-block="chart">
      <figcaption className={styles.chartTitle}>
        <TypedText text={title} as="span" />
      </figcaption>
      {data.map((datum) => (
        <ChartRow key={datum.label} datum={datum} max={max} started={entered} />
      ))}
    </figure>
  );
}
