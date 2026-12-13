'use client';

import { useId, useState } from 'react';
import { Input } from '@/components/ui/input';
import styles from './blog.module.css';

/** Below this many impressions the rate is read with its base (the article's small-base rule). */
export const SMALL_BASE = 300;

/** A blank field, or a finite number of 0 or more; anything else is invalid. */
type Count = number | 'blank' | 'invalid';

function parseCount(text: string): Count {
  const trimmed = text.trim();
  if (trimmed === '') return 'blank';
  const value = Number(trimmed);
  return Number.isFinite(value) && value >= 0 ? value : 'invalid';
}

export type RateResult =
  | { kind: 'rate'; percent: string; small: boolean }
  | { kind: 'empty' }
  | { kind: 'invalid' };

/** Engagement rate = engagements / impressions x 100, one decimal at display. Zero or blank inputs have no rate. */
export function engagementRate(impressionsText: string, engagementsText: string): RateResult {
  const impressions = parseCount(impressionsText);
  const engagements = parseCount(engagementsText);
  if (impressions === 'invalid' || engagements === 'invalid') return { kind: 'invalid' };
  if (impressions === 'blank' || engagements === 'blank' || impressions === 0) return { kind: 'empty' };
  const percent = (engagements / impressions) * 100;
  if (!Number.isFinite(percent)) return { kind: 'invalid' };
  return { kind: 'rate', percent: percent.toFixed(1), small: impressions < SMALL_BASE };
}

const SMALL_BASE_NOTE = 'Small base: under 300 impressions. Read this rate with its base, not alone.';
const INVALID_NOTE = 'Enter numbers of 0 or more in both fields.';

/** Engagement rate calculator for the article: two labelled inputs, one rate, a small-base note or a hint. */
export function RateCalculator() {
  const [impressions, setImpressions] = useState('');
  const [engagements, setEngagements] = useState('');
  const ids = useId();
  const result = engagementRate(impressions, engagements);
  const invalid = result.kind === 'invalid';
  const note = invalid ? INVALID_NOTE : result.kind === 'rate' && result.small ? SMALL_BASE_NOTE : '';

  return (
    <section className={styles.calc} aria-label="Engagement rate calculator" data-blog-block="calculator">
      <div className={styles.calcFields}>
        <label className={styles.calcField} htmlFor={`${ids}-impressions`}>
          <span className={styles.calcLabel}>Impressions</span>
          <Input
            id={`${ids}-impressions`}
            inputMode="numeric"
            autoComplete="off"
            value={impressions}
            aria-invalid={parseCount(impressions) === 'invalid'}
            onChange={(event) => setImpressions(event.target.value)}
          />
        </label>
        <label className={styles.calcField} htmlFor={`${ids}-engagements`}>
          <span className={styles.calcLabel}>Engagements</span>
          <Input
            id={`${ids}-engagements`}
            inputMode="numeric"
            autoComplete="off"
            value={engagements}
            aria-invalid={parseCount(engagements) === 'invalid'}
            onChange={(event) => setEngagements(event.target.value)}
          />
        </label>
      </div>
      <div className={styles.calcResult} aria-live="polite">
        <p className={styles.calcRate}>
          <span>Engagement rate</span>
          <strong>{result.kind === 'rate' ? `${result.percent}%` : '-'}</strong>
        </p>
        <p className={`${styles.calcNote} ${invalid ? styles.calcHint : ''}`}>{note}</p>
      </div>
    </section>
  );
}
