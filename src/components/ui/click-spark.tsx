'use client';

import { useEffect, useRef } from 'react';

type Easing = 'linear' | 'ease-in' | 'ease-in-out' | 'ease-out';

type Spark = {
  x: number;
  y: number;
  angle: number;
  startTime: number;
  elevated: boolean;
};

export function ClickSpark({
  sparkColor = 'var(--accent)',
  sparkSize = 10,
  sparkRadius = 15,
  sparkCount = 8,
  duration = 400,
  easing = 'ease-out',
  extraScale = 1,
}: {
  sparkColor?: string;
  sparkSize?: number;
  sparkRadius?: number;
  sparkCount?: number;
  duration?: number;
  easing?: Easing;
  extraScale?: number;
}) {
  const baseCanvasRef = useRef<HTMLCanvasElement>(null);
  const elevatedCanvasRef = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    const baseCanvas = baseCanvasRef.current;
    const elevatedCanvas = elevatedCanvasRef.current;
    const baseContext = baseCanvas?.getContext('2d');
    const elevatedContext = elevatedCanvas?.getContext('2d');
    if (!baseCanvas || !elevatedCanvas || !baseContext || !elevatedContext) return;

    const sparks: Spark[] = [];
    const motion = window.matchMedia?.('(prefers-reduced-motion: reduce)');
    let disabled = Boolean(motion?.matches);
    let frame = 0;
    let width = window.innerWidth;
    let height = window.innerHeight;
    let dpr = Math.min(window.devicePixelRatio || 1, 2);

    const ease = (progress: number) => {
      switch (easing) {
        case 'linear':
          return progress;
        case 'ease-in':
          return progress * progress;
        case 'ease-in-out':
          return progress < 0.5
            ? 2 * progress * progress
            : -1 + (4 - 2 * progress) * progress;
        default:
          return progress * (2 - progress);
      }
    };

    const sizeCanvas = (
      canvas: HTMLCanvasElement,
      context: CanvasRenderingContext2D,
    ) => {
      const backingWidth = Math.round(width * dpr);
      const backingHeight = Math.round(height * dpr);
      if (canvas.width !== backingWidth || canvas.height !== backingHeight) {
        canvas.width = backingWidth;
        canvas.height = backingHeight;
      }
      context.setTransform(dpr, 0, 0, dpr, 0, 0);
    };

    const releaseElevatedCanvas = () => {
      elevatedCanvas.width = 0;
      elevatedCanvas.height = 0;
    };

    const resize = () => {
      width = window.innerWidth;
      height = window.innerHeight;
      dpr = Math.min(window.devicePixelRatio || 1, 2);
      sizeCanvas(baseCanvas, baseContext);
      if (elevatedCanvas.width > 0) sizeCanvas(elevatedCanvas, elevatedContext);
    };
    const resolvedSparkColor = sparkColor.startsWith('var(')
      ? getComputedStyle(document.documentElement)
          .getPropertyValue(sparkColor.slice(4, -1).trim())
          .trim()
      : sparkColor;

    const prepare = (context: CanvasRenderingContext2D) => {
      context.strokeStyle = resolvedSparkColor;
      context.lineWidth = 2;
      context.lineCap = 'round';
    };

    const draw = (timestamp: number) => {
      frame = 0;
      baseContext.clearRect(0, 0, width, height);
      if (elevatedCanvas.width > 0) {
        elevatedContext.clearRect(0, 0, width, height);
      }
      prepare(baseContext);
      prepare(elevatedContext);

      let activeCount = 0;
      let elevatedActive = false;
      for (const spark of sparks) {
        const elapsed = timestamp - spark.startTime;
        if (elapsed >= duration) continue;

        sparks[activeCount] = spark;
        activeCount += 1;
        elevatedActive ||= spark.elevated;

        const progress = Math.max(0, elapsed / duration);
        const eased = ease(progress);
        const distance = eased * sparkRadius * extraScale;
        const lineLength = sparkSize * (1 - eased);
        const cos = Math.cos(spark.angle);
        const sin = Math.sin(spark.angle);
        const context = spark.elevated ? elevatedContext : baseContext;

        context.beginPath();
        context.moveTo(spark.x + distance * cos, spark.y + distance * sin);
        context.lineTo(
          spark.x + (distance + lineLength) * cos,
          spark.y + (distance + lineLength) * sin,
        );
        context.stroke();
      }
      sparks.length = activeCount;

      if (!elevatedActive && elevatedCanvas.width > 0) releaseElevatedCanvas();
      if (sparks.length > 0) frame = window.requestAnimationFrame(draw);
    };

    const stop = () => {
      if (frame) window.cancelAnimationFrame(frame);
      frame = 0;
      sparks.length = 0;
      baseContext.clearRect(0, 0, width, height);
      if (elevatedCanvas.width > 0) {
        elevatedContext.clearRect(0, 0, width, height);
        releaseElevatedCanvas();
      }
    };

    const handleClick = (event: MouseEvent) => {
      const target = event.target;
      const targetElement =
        target instanceof Element
          ? target
          : target instanceof Node
            ? target.parentElement
            : null;
      if (
        disabled ||
        event.detail === 0 ||
        event.button !== 0 ||
        targetElement?.closest('[data-click-spark="off"], [data-sonner-toaster]')
      ) {
        return;
      }

      const elevated = Boolean(
        targetElement?.closest(
          '.pm-dialog-overlay, .pm-dialog-viewport, .pm-drawer-overlay, .pm-drawer-viewport, .overlay, .lb-overlay',
        ),
      );
      if (elevated && elevatedCanvas.width === 0) {
        sizeCanvas(elevatedCanvas, elevatedContext);
      }

      const startTime = performance.now();
      for (let index = 0; index < sparkCount; index += 1) {
        sparks.push({
          x: event.clientX,
          y: event.clientY,
          angle: (2 * Math.PI * index) / sparkCount,
          startTime,
          elevated,
        });
      }
      if (!frame) frame = window.requestAnimationFrame(draw);
    };

    const syncMotion = () => {
      disabled = Boolean(motion?.matches);
      if (disabled) stop();
    };

    releaseElevatedCanvas();
    resize();
    document.addEventListener('click', handleClick);
    window.addEventListener('resize', resize, { passive: true });
    motion?.addEventListener('change', syncMotion);

    return () => {
      stop();
      document.removeEventListener('click', handleClick);
      window.removeEventListener('resize', resize);
      motion?.removeEventListener('change', syncMotion);
    };
  }, [duration, easing, extraScale, sparkColor, sparkCount, sparkRadius, sparkSize]);

  return (
    <>
      <canvas ref={baseCanvasRef} className="click-spark-canvas" aria-hidden="true" />
      <canvas
        ref={elevatedCanvasRef}
        className="click-spark-canvas click-spark-canvas--elevated"
        aria-hidden="true"
      />
    </>
  );
}
