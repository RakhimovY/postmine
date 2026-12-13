'use client';
import { useEffect, useState } from 'react';

/** Round up to the largest useful unit; never render a seconds-long digit wall. */
export function formatRefreshWait(milliseconds: number): string {
  const seconds = Math.max(1, Math.ceil(milliseconds / 1_000));
  if (seconds < 60) return `${seconds}s`;
  if (seconds < 3_600) return `${Math.ceil(seconds / 60)}m`;
  if (seconds < 86_400) return `${Math.ceil(seconds / 3_600)}h`;
  const days = Math.ceil(seconds / 86_400);
  return days > 99 ? '99d+' : `${days}d`;
}

/** Local display clock only. It never calls a provider or queues a refresh. */
export function useCooldownClock(nextAt: string | null | undefined): number {
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    const deadline = nextAt ? Date.parse(nextAt) : Number.NaN;
    if (!Number.isFinite(deadline)) return;
    let timer: number | undefined;
    const tick = () => {
      const current = Date.now();
      setNow(current);
      if (current < deadline) timer = window.setTimeout(tick, 250);
    };
    timer = window.setTimeout(tick, 0);
    return () => clearTimeout(timer);
  }, [nextAt]);

  return now;
}
