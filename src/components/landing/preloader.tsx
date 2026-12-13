'use client';

import { useEffect, useState } from 'react';
import { useTranslations } from 'next-intl';
import { emitRevealed } from './reveal-signal';
import { hasSeenIntro, markIntroSeen } from './preloader-session';

const BOXES = 10;

/**
 * Preloader , the skiper15 "box loading" preloader adapted to our premium-dark
 * tokens (no framer-motion). A row of boxes fills left-to-right while a percent
 * counter runs 0 -> 100, then the whole screen leaves like a curtain (slides up)
 * to reveal the landing underneath. Shows ONCE per session and is disabled under
 * prefers-reduced-motion, so it stays a flourish, not a load tax. The landing is
 * already in the DOM behind it (SEO/LCP-safe); a safety timer guarantees it never
 * traps the page.
 *
 * W10 T2 (founder decision): the SAME branded curtain doubles as the dashboard
 * route's loading.tsx via `mode="route"`. Route mode is deliberately dumb - it
 * has NO progress timer, NO staged status, NO artificial minimum and NO
 * self-dismiss: it just paints the curtain instantly (boxes sweep as an honest
 * indeterminate "working" signal, one fixed status line) and stays until React
 * unmounts loading.tsx the moment the real page streams in. It also never fires
 * the landing reveal signal (irrelevant off the landing). Markup is shared with
 * the landing path (no fork), only the drive differs.
 */
export function Preloader({ mode = 'landing' }: { mode?: 'landing' | 'route' }) {
  const t = useTranslations('landing.preloader');
  const [phase, setPhase] = useState<'run' | 'out' | 'done'>('run');
  const [pct, setPct] = useState(0);
  const route = mode === 'route';

  useEffect(() => {
    // Route mode: no progress timer / min-display / window.load / reveal signal / self-dismiss.
    // The curtain stays put and is torn down by React when the streamed page replaces loading.tsx.
    if (route) return;

    // OAuth belongs on /api/auth/callback, but stale provider returns and pasted URLs can still
    // reach the landing with auth parameters in the query or fragment. Never leave that recovery
    // surface behind the decorative progress curtain, and never render provider-supplied text.
    const authReturn = /(?:^|[?#&])(code|error|error_code|error_description|access_token)=/i
      .test(`${window.location.search}${window.location.hash}`);
    if (authReturn) {
      const reveal = window.setTimeout(() => {
        setPhase('done');
        emitRevealed();
      }, 0);
      return () => window.clearTimeout(reveal);
    }

    const reduce = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    if (reduce) {
      // Hydration-safe: SSR renders the loader, so we clear it here in the effect
      // rather than via a useState initializer (matchMedia is client-only).
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setPhase('done');
      emitRevealed();
      return;
    }

    // The curtain leaves once the landing is ready to show: this effect runs after hydration, and
    // the document fonts have settled. There is no minimum and no wait for every image. MAX is a
    // safety cap so a stuck font request never traps the page.
    if (hasSeenIntro()) {
      // Later landing loads in this tab session show the page at once (the pre-paint script
      // already hid the server-rendered curtain). The reveal fires now: nothing waits for it.
      setPhase('done');
      emitRevealed();
      return;
    }
    markIntroSeen();

    const MAX = 8000;
    const timers: number[] = [];
    let raf = 0;
    let cur = 0;
    let finished = false;
    let disposed = false;
    const tick = () => {
      cur += (90 - cur) * 0.14;
      setPct(Math.round(cur));
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);

    const exit = () => {
      if (finished || disposed) return;
      finished = true;
      cancelAnimationFrame(raf);
      setPct(100);
      timers.push(window.setTimeout(() => {
        setPhase('out');
        emitRevealed();
      }, 260));
      timers.push(window.setTimeout(() => setPhase('done'), 260 + 760));
    };
    const fontsReady: Promise<unknown> = document.fonts ? document.fonts.ready : Promise.resolve();
    void fontsReady.then(exit);
    timers.push(window.setTimeout(exit, MAX));

    return () => {
      disposed = true;
      cancelAnimationFrame(raf);
      timers.forEach((id) => window.clearTimeout(id));
    };
  }, [route]);

  // Lock the page scroll while the loader is on screen (no scrolling the landing
  // behind the curtain).
  useEffect(() => {
    if (phase === 'done') return;
    const prev = document.documentElement.style.overflow;
    document.documentElement.style.overflow = 'hidden';
    return () => {
      document.documentElement.style.overflow = prev;
    };
  }, [phase]);

  if (phase === 'done') return null;

  // Route mode has no percent: the boxes sweep as an indeterminate "working" wave, the corner
  // notes are all shown at once (no pct-staged fade-in), and the foot carries a single, fixed
  // dashboard status line (reusing the existing `status.workspace` copy) with no percent readout.
  const filled = Math.round((pct / 100) * BOXES);
  const status = route
    ? t('status.workspace')
    : pct < 25
      ? t('status.booting')
      : pct < 55
        ? t('status.workspace')
        : pct < 100
          ? t('status.almost')
          : t('status.ready');
  return (
    <div
      className={`pm-preloader${phase === 'out' ? ' is-out' : ''}${route ? ' is-route' : ''}`}
      aria-hidden="true"
      data-click-spark="off"
    >
      <div className={`pm-note pm-note-tr mono${route || pct >= 18 ? ' is-in' : ''}`}>
        {t('madePre')} <span className="pm-heart">&#9829;</span> {t('madePost')}
      </div>
      <div className={`pm-note pm-note-bl mono${route || pct >= 45 ? ' is-in' : ''}`}>
        {t('copilot')}
        <br />
        <br />
        PostMine &middot; 2026
      </div>
      <div className={`pm-note pm-note-br${route || pct >= 70 ? ' is-in' : ''}`}>
        <div className="pm-note-h mono">{t('waitHead')}</div>
        <p>{t('waitBody')}</p>
      </div>
      <div className="pm-loader-card">
        <div className="pm-loader-head mono">
          <span>{t('loader')}</span>
          <span className="pm-loader-chrome">
            <i />
            <i />
          </span>
        </div>
        <div className={`pm-loader-boxes${route ? ' is-indeterminate' : ''}`}>
          {Array.from({ length: BOXES }).map((_, i) => (
            <span
              key={i}
              className={`pm-loader-box${!route && i < filled ? ' is-on' : ''}`}
              style={route ? { animationDelay: `${i * 90}ms` } : undefined}
            />
          ))}
        </div>
        <div className="pm-loader-foot mono">
          <span className="pm-loader-status">{status}</span>
          {!route && <span className="pm-loader-pct">{pct}%</span>}
        </div>
      </div>
    </div>
  );
}
