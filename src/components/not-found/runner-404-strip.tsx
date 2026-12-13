'use client';




import { useCallback, useEffect, useRef, useState } from 'react';
import { useLocale, useTranslations } from 'next-intl';
import type { RunnerGame, RunnerSfx } from '@/components/landing/runner/runtime';
import { paintPoster } from '@/components/landing/runner/sprites';
import { readRunnerMuted, saveRunnerMuted } from '@/components/landing/runner/mute';
import { MuteIcon } from '@/components/landing/runner/mute-icon';
import {
  challengeShareUrl,
  isInteractiveEventTarget,
  rankKeyForScore,
} from '@/components/landing/runner/discount';
import { xWebIntentUrl } from '@/lib/platforms/x/web-intent';
import { Button } from '@/components/ui/button';


/** UTM campaign that attributes challenge traffic to the 404 strip. */
export const RUNNER_404_UTM_CAMPAIGN = 'runner_404';

/**
 * Pre-filled X composer URL for the 404 strip's challenge button. Reuses the
 * core share-URL builder (localized landing + ?score=N + UTM) and overrides
 * ONLY utm_campaign, so 404-sourced visits attribute separately from the
 * landing's runner_challenge traffic.
 */
export function runner404IntentUrl(
  text: string,
  origin: string,
  locale: string,
  score: number,
): string {
  const url = new URL(challengeShareUrl(origin, `/${locale}`, score));
  url.searchParams.set('utm_campaign', RUNNER_404_UTM_CAMPAIGN);
  return xWebIntentUrl(text, url.toString());
}

export function Runner404Strip() {
  const tr = useTranslations('landing.runner');
  const locale = useLocale();

  const stageRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const gameRef = useRef<RunnerGame | null>(null);
  const sfxRef = useRef<RunnerSfx | null>(null);
  const loadingRef = useRef(false);

  const [phase, setPhase] = useState<'idle' | 'playing' | 'over'>('idle');
  const [finalScore, setFinalScore] = useState(0);
  const [muted, setMuted] = useState(false);

  // Persisted mute preference (read post-mount; localStorage is client-only).
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setMuted(readRunnerMuted());
  }, []);

  const toggleMuted = () => {
    const next = !muted;
    setMuted(next);
    sfxRef.current?.setMuted(next);
    saveRunnerMuted(next);
  };

  const startGame = useCallback(async () => {
    if (loadingRef.current) return;
    const existing = gameRef.current;
    if (existing) {
      setPhase('playing');
      existing.start();
      return;
    }
    const canvas = canvasRef.current;
    if (!canvas) return;
    loadingRef.current = true;
    try {
      // The core's ONE dynamic boundary: engine + audio arrive as a single chunk.
      const { createRunnerGame, createRunnerSfx } = await import(
        '@/components/landing/runner/runtime'
      );
      if (!canvasRef.current || gameRef.current) return;
      sfxRef.current = createRunnerSfx(readRunnerMuted());
      gameRef.current = createRunnerGame(canvas, {
        strings: {
          score: tr('hud.score'),
          paused: tr('hud.paused'),
          resumeHint: tr('hud.resumeHint'),
        },
        reducedMotion: window.matchMedia('(prefers-reduced-motion: reduce)').matches,
        sfx: {
          jump: () => sfxRef.current?.jump(),
          pickup: (gem) => sfxRef.current?.pickup(gem),
          gameOver: () => sfxRef.current?.gameOver(),
        },
        onGameOver: (score) => {
          setFinalScore(score);
          setPhase('over');
        },
      });
      setPhase('playing');
      gameRef.current.start();
    } finally {
      loadingRef.current = false;
    }
  }, [tr]);

  // Auto-pause when the strip scrolls offscreen (blur/tab-hide lives in the engine).
  useEffect(() => {
    const stage = stageRef.current;
    if (!stage || typeof IntersectionObserver === 'undefined') return;
    const io = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => !e.isIntersecting)) gameRef.current?.pause();
      },
      { threshold: 0.15 },
    );
    io.observe(stage);
    return () => io.disconnect();
  }, []);

  // Static idle poster: one paint on mount (and on resize while idle) - no rAF.
  useEffect(() => {
    if (phase !== 'idle') return;
    const paint = () => {
      if (canvasRef.current) paintPoster(canvasRef.current);
    };
    paint();
    window.addEventListener('resize', paint);
    return () => window.removeEventListener('resize', paint);
  }, [phase]);

  // Space starts (idle) / restarts (over) the run - only while the strip is in
  // the viewport, never for a focused interactive element, and always with
  // preventDefault so the page never scrolls. While playing the engine owns Space.
  useEffect(() => {
    if (phase === 'playing') return;
    const onKey = (e: KeyboardEvent) => {
      if (e.code !== 'Space' || e.repeat) return;
      if (isInteractiveEventTarget(e.target)) return;
      const stage = stageRef.current;
      if (!stage) return;
      const rect = stage.getBoundingClientRect();
      if (rect.bottom <= 0 || rect.top >= window.innerHeight) return;
      e.preventDefault();
      void startGame();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [phase, startGame]);

  useEffect(
    () => () => {
      gameRef.current?.destroy();
      sfxRef.current?.dispose();
    },
    [],
  );

  const rankKey = rankKeyForScore(finalScore);
  const shareHref =
    phase === 'over' && typeof window !== 'undefined'
      ? runner404IntentUrl(
          tr('shareText', { score: finalScore, rank: tr(`ranks.${rankKey}`) }),
          window.location.origin,
          locale,
          finalScore,
        )
      : undefined;

  return (
    <section className="nfr" aria-label={tr('sectionLabel')}>
      {/* Full-bleed strip, same lrun-* styles as the landing (mobile height +
          breathing margins come from the shared media query). No heading -
          the poster CTA is the whole invitation (founder QA 2026-07-23). */}
      <div className="lrun-stage" ref={stageRef}>
        <canvas ref={canvasRef} className="lrun-canvas" role="img" aria-label={tr('canvasAria')} />
        {phase !== 'idle' && (
          <button
            type="button"
            className="lrun-mute"
            onClick={toggleMuted}
            aria-label={muted ? tr('unmute') : tr('mute')}
            aria-pressed={muted}
          >
            <MuteIcon muted={muted} />
          </button>
        )}
        {phase === 'idle' && (
          <button type="button" className="lrun-overlay lrun-poster" onClick={() => void startGame()}>
            <span className="lrun-poster-cta">{tr('posterCta')}</span>
            <span className="lrun-poster-hint">{tr('posterHint')}</span>
          </button>
        )}
        {phase === 'over' && (
          <div className="lrun-overlay lrun-over pm-appear">
            <span className="lrun-rank-kicker">{tr('over.kicker')}</span>
            <strong className="lrun-rank">{tr(`ranks.${rankKey}`)}</strong>
            <span className="lrun-score">{tr('over.score', { score: finalScore })}</span>
            <div className="lrun-actions">
              <Button type="button" variant="ghost" onClick={() => void startGame()}>
                {tr('over.replay')}
              </Button>
              <a
                className="btn btn-primary"
                href={shareHref}
                target="_blank"
                rel="noopener noreferrer"
              >
                {tr('over.share')}
              </a>
            </div>
          </div>
        )}
      </div>
    </section>
  );
}
