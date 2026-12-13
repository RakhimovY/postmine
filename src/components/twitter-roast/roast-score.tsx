'use client';

import { useEffect, useState } from 'react';
import { scoreLabel, scoreTone } from '@/lib/twitter-roast/score';
import { RoastShareControls } from './roast-share-controls';
import { Button } from '@/components/ui/button';
import styles from './roast.module.css';

/** Mockup count-up (roast-preview: 45 steps x 28 ms), linear from 0 to the final value. */
export const SCORE_COUNT_UP_MS = 1260;



export function RoastScore({
  phase,
  providerMode = 'demo',
  score,
  reducedMotion,
  onRetry,
  handle,
  scoreRef,
  note,
  busy = false,
}: {
  phase: string;
   
  providerMode?: 'demo' | 'live';
  score: number | null;
  reducedMotion: boolean;
  onRetry: () => void;
  /** Bare handle of the audited account; share controls need a real one, never a placeholder. */
  handle?: string | null;
  scoreRef?: React.RefObject<HTMLDivElement | null>;
   
  note?: string;
   
  busy?: boolean;
}) {
  const settled = phase === 'completed' || phase === 'partial';
  const hasScore = settled && score !== null;
  const tone = score !== null ? scoreTone(score) : null;
  // The count-up value belongs to one settled reading: leaving it (a new run) drops the old
  // value during render, so the next reading starts from a visible 0 instead of a stale one.
  const [animatedValue, setAnimatedValue] = useState<number | null>(null);
  const reading = hasScore ? score : null;
  const [countedReading, setCountedReading] = useState(reading);
  if (countedReading !== reading) {
    setCountedReading(reading);
    setAnimatedValue(null);
  }

  // Linear count-up timed from its first frame; the loop state lives in rAF callbacks,
  // never in effect-body setState.
  useEffect(() => {
    if (!hasScore || score === null || reducedMotion) return;
    let frame: number | null = null;
    let startedAt: number | null = null;
    const tick = (now: number) => {
      startedAt ??= now;
      const progress = Math.min(1, (now - startedAt) / SCORE_COUNT_UP_MS);
      setAnimatedValue(Math.round(score * progress));
      frame = progress < 1 ? requestAnimationFrame(tick) : null;
    };
    frame = requestAnimationFrame(tick);
    return () => {
      if (frame !== null) cancelAnimationFrame(frame);
    };
  }, [hasScore, score, reducedMotion]);

  const shown = hasScore ? (reducedMotion ? score : (animatedValue ?? 0)) : null;

  return (
    <div
      ref={scoreRef}
      // The shared entrance primitive (globals .pm-appear, reduced-motion aware); a CSS-module
      // `animation: pm-appear` would be scoped to a keyframe name that does not exist.
      className={`${styles.score}${hasScore ? ' pm-appear' : ''}`}
      data-tone={tone ?? undefined}
      data-ready={hasScore ? 'true' : 'false'}
      aria-label={
        score !== null && tone
          ? `${providerMode === 'demo' ? 'Demo slop score' : 'Slop score'}: ${score} percent. ${scoreLabel(tone)}.`
          : note ?? 'Score awaiting audit'
      }
    >
      <div className={styles.inkReading} data-ready={hasScore ? 'true' : 'false'}>
        <span className={styles.inkNumber}>{shown ?? ''}</span>
        {hasScore && <span className={styles.inkUnit}>%</span>}
      </div>
      <span className={styles.inkLabel} data-ready={hasScore ? 'true' : 'false'}>
        {hasScore && tone ? scoreLabel(tone) : null}
      </span>
      {!settled && (
        <div className={styles.scoreSkeleton} role="img" aria-label="Score awaiting audit">
          <i /><i /><i />
        </div>
      )}
      {settled && score === null && (
        <p className={styles.scoreNote}>
          {note ?? (phase === 'partial' ? 'Not enough assessed posts to score yet.' : 'No eligible posts to score.')}
        </p>
      )}
      {settled && phase === 'partial' && (
        <Button
          type="button"
          variant="secondary"
          onClick={onRetry}
          disabled={busy}
          loading={busy}
        >
          Retry
        </Button>
      )}
      {
}
      {phase === 'completed' && score !== null && tone && handle && (
        <RoastShareControls handle={handle} score={score} verdict={scoreLabel(tone)} />
      )}
    </div>
  );
}
