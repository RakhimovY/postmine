'use client';

import { useEffect, useRef } from 'react';
import { paintPixelCover, runPixelDissolve } from '@/lib/pixel-dissolve';

const REVEAL_DURATION = 950;

/** Shared token-colored pixel dissolve over the founder-approved final CTA shell. */
export function PixelReveal() {
  const canvasRef = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    const host = canvas?.parentElement;
    if (!canvas || !host) return;
    const motionOK = window.matchMedia?.('(prefers-reduced-motion: no-preference)').matches ?? true;
    if (!motionOK) return;

    const paintCover = () => paintPixelCover(canvas);
    paintCover();
    window.addEventListener('resize', paintCover);

    let cancel: (() => void) | null = null;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries[0]?.isIntersecting) {
          window.removeEventListener('resize', paintCover);
          cancel = runPixelDissolve(canvas, { direction: 'reveal', duration: REVEAL_DURATION });
          observer.disconnect();
        }
      },
      { threshold: 0.3 },
    );
    observer.observe(host);

    return () => {
      observer.disconnect();
      cancel?.();
      window.removeEventListener('resize', paintCover);
    };
  }, []);

  return <canvas ref={canvasRef} className="pxr-cover" aria-hidden="true" />;
}
