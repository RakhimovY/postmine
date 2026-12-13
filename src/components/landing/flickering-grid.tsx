'use client';

import { useEffect, useRef } from 'react';
import { useAppTheme } from '@/components/app/theme-provider';
import s from './flickering-grid.module.css';

/** Decorative canvas of small accent squares that flicker; static under reduced motion. */
export function FlickeringGrid() {
  const ref = useRef<HTMLCanvasElement>(null);
  const { preference } = useAppTheme();
  useEffect(() => {
    const canvas = ref.current;
    const ctx = canvas?.getContext('2d');
    if (!canvas || !ctx) return;
    const cell = 4;
    const step = 10;
    const systemTheme = window.matchMedia('(prefers-color-scheme: dark)');
    let color = '';
    let cols = 0;
    let alphas = new Float32Array(0);
    const resize = () => {
      const dpr = window.devicePixelRatio || 1;
      canvas.width = canvas.clientWidth * dpr;
      canvas.height = canvas.clientHeight * dpr;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      cols = Math.ceil(canvas.clientWidth / step);
      alphas = Float32Array.from({ length: cols * Math.ceil(canvas.clientHeight / step) }, () => Math.random() * 0.25);
    };
    const draw = () => {
      color = getComputedStyle(canvas).color;
      ctx.clearRect(0, 0, canvas.clientWidth, canvas.clientHeight);
      ctx.fillStyle = color;
      for (let i = 0; i < alphas.length; i++) {
        ctx.globalAlpha = alphas[i];
        ctx.fillRect((i % cols) * step, Math.floor(i / cols) * step, cell, cell);
      }
    };
    const onResize = () => {
      resize();
      draw();
    };
    onResize();
    window.addEventListener('resize', onResize);
    systemTheme.addEventListener('change', draw);
    let frame = 0;
    if (!window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      let last = 0;
      const tick = (time: number) => {
        frame = requestAnimationFrame(tick);
        if (document.hidden || time - last < 90) return;
        last = time;
        // Repaint only the ~2% of cells that flicker this tick, so a tall viewport stays cheap.
        ctx.fillStyle = color;
        for (let n = Math.ceil(alphas.length * 0.02); n > 0; n--) {
          const i = Math.floor(Math.random() * alphas.length);
          const x = (i % cols) * step;
          const y = Math.floor(i / cols) * step;
          alphas[i] = Math.random() * 0.3;
          ctx.clearRect(x, y, cell, cell);
          ctx.globalAlpha = alphas[i];
          ctx.fillRect(x, y, cell, cell);
        }
      };
      frame = requestAnimationFrame(tick);
    }
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener('resize', onResize);
      systemTheme.removeEventListener('change', draw);
    };
  }, [preference]);
  return <canvas ref={ref} className={s.grid} aria-hidden="true" />;
}
