'use client';

import { useEffect, useRef } from 'react';
import s from './text-art.module.css';

/** Figures on a 24 x 24 board: filled paths, or strokes of the given width. */
const SHAPES = {
  bubble: [{ d: 'M4 3h16a3 3 0 0 1 3 3v9a3 3 0 0 1-3 3h-9l-6 5v-5H4a3 3 0 0 1-3-3V6a3 3 0 0 1 3-3Z' }, { d: 'M6 8.4h12M6 12.6h8', cut: 1.5 }],
  feather: [{ d: 'M22 2C13 2 6 6 5 14l-1 5 5-1c8-1 13-7 13-16Z' }, { d: 'M2 22 16 8M8.500 15.500h7M11.500 12.500h7', cut: 1.1 }, { d: 'M1.500 22.500 6 18', width: 1.4 }],
  mic: [{ d: 'M8 6a4 4 0 0 1 8 0v5a4 4 0 0 1-8 0Z' }, { d: 'M4.500 10.500v1a7.500 7.500 0 0 0 15 0v-1M12 19v3.500M8 22.500h8', width: 1.8 }],
  chart: [{ d: 'M2 16h4v7H2ZM8 12.500h4V23H8ZM14 14h4v9h-4ZM20 8h3.500v15H20Z' }, { d: 'M2 11.500 8.500 6l5 3.500L22 1.500M16.500 1.500H22V7', width: 1.4 }],
  arch: [{ d: 'M2 23V12a10 10 0 0 1 20 0v11', width: 2 }, { d: 'M6 23V12.500a6 6 0 0 1 12 0V23', width: 1.7 }, { d: 'M9.700 23V13.500a2.300 2.300 0 0 1 4.600 0V23', width: 1.5 }],
} satisfies Record<string, Array<{ d: string; width?: number; cut?: number }>>;

const COLS = 46;
const ROWS = 30;
const GLYPHS = '.:+x#';

/** A figure set in small characters with a slow wave of light. Drawn once when it may not move. */
export function TextArt({ shape, live }: { shape: keyof typeof SHAPES; live: boolean }) {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const canvas = ref.current;
    const ctx = canvas?.getContext('2d');
    if (!canvas || !ctx || !canvas.clientWidth) return;
    const mask = new OffscreenCanvas(COLS, ROWS).getContext('2d')!;
    // Characters are taller than wide, so the board is stretched back to square here.
    mask.setTransform(ROWS / 24 * 1.55, 0, 0, ROWS / 24, (COLS - ROWS * 1.55) / 2, 0);
    mask.lineCap = 'round';
    mask.lineJoin = 'round';
    for (const { d, width, cut } of SHAPES[shape] as Array<{ d: string; width?: number; cut?: number }>) {
      const path = new Path2D(d);
      mask.globalCompositeOperation = cut ? 'destination-out' : 'source-over';
      mask.lineWidth = width ?? cut ?? 0;
      if (width || cut) mask.stroke(path);
      else mask.fill(path);
    }
    const alpha = mask.getImageData(0, 0, COLS, ROWS).data;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const width = canvas.clientWidth;
    const height = canvas.clientHeight;
    canvas.width = width * dpr;
    canvas.height = height * dpr;
    ctx.scale(dpr, dpr);
    const cell = Math.min(width / COLS, height / ROWS / 1.55);
    const left = (width - cell * COLS) / 2;
    const top = (height - cell * 1.55 * ROWS) / 2;
    ctx.font = `600 ${cell * 1.6}px ${getComputedStyle(canvas).fontFamily}`;
    ctx.fillStyle = getComputedStyle(canvas).color;
    const draw = (time: number) => {
      ctx.clearRect(0, 0, width, height);
      for (let y = 0; y < ROWS; y++) for (let x = 0; x < COLS; x++) {
        const cover = alpha[(y * COLS + x) * 4 + 3] / 255;
        if (cover < 0.3) continue;
        const wave = 0.5 + 0.5 * Math.sin(x * 0.22 + y * 0.3 - time / 700);
        ctx.globalAlpha = (0.35 + 0.65 * wave) * cover;
        ctx.fillText(GLYPHS[Math.min(GLYPHS.length - 1, Math.floor(wave * GLYPHS.length))], left + x * cell, top + (y + 0.8) * cell * 1.55);
      }
    };
    draw(0);
    if (!live) return;
    let frame = 0;
    let last = 0;
    frame = requestAnimationFrame(function tick(time) {
      frame = requestAnimationFrame(tick);
      if (time - last < 70) return;
      last = time;
      draw(time);
    });
    return () => cancelAnimationFrame(frame);
  }, [shape, live]);
  return <canvas ref={ref} className={s.art} aria-hidden="true" />;
}
