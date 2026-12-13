'use client';




import { useEffect } from 'react';

export const ACTIVITY_BEACON_INTERVAL_MS = 3_600_000;
const STORAGE_KEY = 'pm.xAnalyticsActivityAt';

export function ActivityBeacon() {
  useEffect(() => {
    let memory = 0;
    const readLast = () => {
      try {
        return Number(window.sessionStorage.getItem(STORAGE_KEY)) || memory;
      } catch {
        return memory;
      }
    };
    const onInteraction = () => {
      if (document.visibilityState !== 'visible') return;
      const now = Date.now();
      if (now - readLast() < ACTIVITY_BEACON_INTERVAL_MS) return;
      memory = now;
      try {
        window.sessionStorage.setItem(STORAGE_KEY, String(now));
      } catch {
        // Storage unavailable: the in-memory stamp still limits this tab.
      }
      void fetch('/api/x-analytics/activity', { method: 'POST', keepalive: true }).catch(() => undefined);
    };
    const events = ['pointerdown', 'keydown', 'popstate'] as const;
    for (const type of events) window.addEventListener(type, onInteraction, { capture: true, passive: true });
    return () => {
      for (const type of events) window.removeEventListener(type, onInteraction, { capture: true });
    };
  }, []);
  return null;
}
