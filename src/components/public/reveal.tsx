'use client';

/**
 * Reveal - landing scroll-reveal + scroll-progress engine.
 *
 * Ported from mockup/assets/reveal.js (plain JS, no deps) into a client component
 * that runs once on mount and re-runs when the locale-driven content changes.
 *
 * Behaviour, preserved verbatim from the mockup:
 *  - .pm-anim gate on <html>: only hides pre-reveal content once it confirms the
 *    CSS animation timeline actually advances (so content can never get stuck
 *    invisible on a frozen timeline). Removed on unmount.
 *  - Adds .in-view to [data-reveal] / .draw-line / .pulse-once when they enter the
 *    viewport (rAF + scroll, which was more reliable than IO in the mockup embeds).
 *  - Auto-staggers [data-reveal-group] children via the --i / --stagger vars.
 *  - Scroll-progress bar fallback when animation-timeline is unsupported.
 *  - Subtle bg tint shift + heading parallax (wide screens, non-reduced-motion).
 *
 * Render this once inside the landing page; it owns no markup of its own (returns
 * null) and cleans up all listeners + the .pm-anim class on unmount.
 */

import { useEffect } from 'react';

export function Reveal() {
  useEffect(() => {
    const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    const root = document.documentElement;
    const cleanups: Array<() => void> = [];

    // ---- anim gate: confirm the timeline advances, then enable hidden pre-state.
    if (!reduce) {
      const t0 =
        (document.timeline && document.timeline.currentTime) || performance.now();
      requestAnimationFrame(() => {
        requestAnimationFrame(() => {
          const t1 =
            (document.timeline && document.timeline.currentTime) ||
            performance.now();
          if (typeof t1 === 'number' && typeof t0 === 'number' && t1 > t0) {
            root.classList.add('pm-anim');
          }
        });
      });
    }

    // ---- stagger indices ----
    document.querySelectorAll<HTMLElement>('[data-reveal-group]').forEach((group) => {
      const stagger = group.getAttribute('data-stagger');
      Array.prototype.forEach.call(group.children, (child: Element, i: number) => {
        const el = child as HTMLElement;
        if (el.hasAttribute('data-reveal')) {
          el.style.setProperty('--i', String(i));
          if (stagger) el.style.setProperty('--stagger', stagger);
        }
        el
          .querySelectorAll?.('[data-reveal][data-stagger-child]')
          .forEach((c) => (c as HTMLElement).style.setProperty('--i', String(i)));
      });
    });

    // ---- reveal: scroll / rAF based ----
    const items = Array.prototype.slice.call(
      document.querySelectorAll('[data-reveal], .draw-line, .pulse-once'),
    ) as HTMLElement[];
    let pending = items.slice();
    if (reduce) {
      items.forEach((el) => el.classList.add('in-view'));
      pending = [];
    }
    const revealCheck = () => {
      if (!pending.length) return;
      const vh = window.innerHeight || document.documentElement.clientHeight;
      pending = pending.filter((el) => {
        const r = el.getBoundingClientRect();
        if (r.top < vh * 0.92 && r.bottom > 0) {
          el.classList.add('in-view');
          return false;
        }
        return true;
      });
    };
    if (!reduce) {
      revealCheck();
      requestAnimationFrame(revealCheck);
      const lateId = window.setTimeout(revealCheck, 120);
      cleanups.push(() => window.clearTimeout(lateId));
      let rTick = false;
      const onScrollReveal = () => {
        if (!rTick) {
          rTick = true;
          requestAnimationFrame(() => {
            rTick = false;
            revealCheck();
          });
        }
      };
      window.addEventListener('scroll', onScrollReveal, { passive: true });
      window.addEventListener('resize', onScrollReveal, { passive: true });
      cleanups.push(() => {
        window.removeEventListener('scroll', onScrollReveal);
        window.removeEventListener('resize', onScrollReveal);
      });
    }

    // ---- scroll-progress fallback ----
    const bar = document.querySelector<HTMLElement>('.scroll-progress');
    const supportsTimeline =
      typeof CSS !== 'undefined' &&
      CSS.supports &&
      CSS.supports('animation-timeline: scroll()');
    if (bar && !supportsTimeline && !reduce) {
      const onScroll = () => {
        const h = document.documentElement;
        const max = h.scrollHeight - h.clientHeight;
        const p = max > 0 ? h.scrollTop / max : 0;
        bar.style.transform = `scaleX(${p})`;
      };
      window.addEventListener('scroll', onScroll, { passive: true });
      onScroll();
      cleanups.push(() => window.removeEventListener('scroll', onScroll));
    }

    // ---- bg tint shift + heading parallax ----
    if (!reduce) {
      const wide = window.matchMedia('(min-width: 768px)');
      let headings: HTMLElement[] = [];
      const refreshHeadings = () => {
        headings = wide.matches
          ? (Array.prototype.slice.call(
              document.querySelectorAll('[data-parallax]'),
            ) as HTMLElement[])
          : [];
      };
      refreshHeadings();
      let ticking = false;
      const update = () => {
        ticking = false;
        const h = document.documentElement;
         
        // removed 2026-07-04, founder call: the page stays pure token-black at every scroll.)
        if (wide.matches) {
          const vh = h.clientHeight;
          headings.forEach((el) => {
            const rect = el.getBoundingClientRect();
            const center = rect.top + rect.height / 2;
            const off = (center - vh / 2) / vh;
            el.style.transform = `translateY(${(off * -14).toFixed(1)}px)`;
          });
        }
      };
      const req = () => {
        if (!ticking) {
          ticking = true;
          requestAnimationFrame(update);
        }
      };
      const onResize = () => {
        refreshHeadings();
        req();
      };
      window.addEventListener('scroll', req, { passive: true });
      window.addEventListener('resize', onResize, { passive: true });
      update();
      cleanups.push(() => {
        window.removeEventListener('scroll', req);
        window.removeEventListener('resize', onResize);
      });

       
      // One delegated listener sets --mx/--my (%) on the hovered card; CSS paints
      // a white radial at that point (gated to hover + no-reduced-motion in CSS).
      const spotSel = '.pdeck-card, .lhow-step';
      const onSpot = (e: PointerEvent) => {
        const card = (e.target as HTMLElement | null)?.closest?.(spotSel) as HTMLElement | null;
        if (!card) return;
        const rect = card.getBoundingClientRect();
        card.style.setProperty('--mx', `${((e.clientX - rect.left) / rect.width) * 100}%`);
        card.style.setProperty('--my', `${((e.clientY - rect.top) / rect.height) * 100}%`);
      };
      window.addEventListener('pointermove', onSpot, { passive: true });
      cleanups.push(() => window.removeEventListener('pointermove', onSpot));
    }

    return () => {
      cleanups.forEach((fn) => fn());
      root.classList.remove('pm-anim');
    };
  }, []);

  return null;
}
