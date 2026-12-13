'use client';

import { useCallback, useEffect, useMemo, useSyncExternalStore } from 'react';
import { useTranslations } from 'next-intl';
import { notify } from '@/lib/toast';
import type { HomeBundleResponse, ReadResult } from './contracts';
import { AnalyticsReadError, needsLiveRead, readAnalytics } from './use-analytics-read';

type Snapshot = { result: ReadResult<HomeBundleResponse> | null; busy: boolean; failed: boolean };
const FIVE_MINUTES = 5 * 60_000;

/** One currently observed user/project/account slot in this document; never auth/session storage. */
class HomeAnalyticsSlot {
  private snapshot: Snapshot = { result: null, busy: true, failed: false };
  private listeners = new Set<() => void>();
  private generation = 0;
  private flight: Promise<void> | null = null;
  private successfulAt: number | null = null;
  private retired = false;
  private notified = false;

  constructor(readonly identity: string, readonly scopeKey: string | null, readonly enabled: boolean) {
    this.snapshot = { result: null, busy: enabled, failed: false };
  }
  subscribe = (listener: () => void) => { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; };
  getSnapshot = () => this.snapshot;
  reportFailure(report: () => void) {
    if (this.snapshot.failed && !this.notified) { this.notified = true; report(); }
  }
  private publish(snapshot: Snapshot) {
    this.snapshot = snapshot;
    for (const listener of this.listeners) listener();
  }
  retire() {
    this.retired = true;
    this.generation += 1;
    this.flight = null;
    this.successfulAt = null;
    this.snapshot = { result: null, busy: false, failed: false };
  }
  load(refresh: boolean, asOf?: string) {
    if (this.retired || !this.enabled) return;
    if (!refresh && this.flight) return this.flight;
    if (!refresh && this.successfulAt !== null && Date.now() - this.successfulAt < FIVE_MINUTES) return;
    const generation = ++this.generation;
    this.successfulAt = null;
    if (refresh) this.notified = false;
    this.publish({ ...this.snapshot, busy: true, failed: false });
    const query = `period=7d&source=auto${refresh ? '&refresh=1' : asOf ? `&asOf=${encodeURIComponent(asOf)}` : ''}`;
    const current = () => !this.retired && generation === this.generation;
    this.flight = readAnalytics<HomeBundleResponse>(`/api/x-analytics/home?${query}`).then((result) => {
      if (!current()) return;
      const data = result.data;
      if ('overview' in data && this.scopeKey !== null && data.overview.analyticsHistory.scopeKey !== this.scopeKey) {
        // The observed account was superseded on the server. Never lend it the retained private value.
        this.publish({ result: null, busy: false, failed: false });
        return;
      }
      if ('overview' in data && this.scopeKey !== null && result.dataStamp
        && data.views.status === 'ok' && data.publicInteractions.status === 'ok'
        && !needsLiveRead({ ...data.overview.state, dataStamp: result.dataStamp })) this.successfulAt = Date.now();
      this.notified = false;
      this.publish({ result, busy: false, failed: false });
    }).catch((error: unknown) => {
      if (!current()) return;
      const sessionEnded = error instanceof AnalyticsReadError && error.status === 401;
      this.publish({ result: sessionEnded ? null : this.snapshot.result, busy: false, failed: true });
    }).finally(() => { if (current()) this.flight = null; });
    return this.flight;
  }
}

let retained: HomeAnalyticsSlot | null = null;

/** Synchronous external-store selection never returns a superseded private record, even before effects run. */
function selectSlot(identity: string, scopeKey: string | null, enabled: boolean) {
  if (typeof window === 'undefined') return new HomeAnalyticsSlot(identity, scopeKey, enabled);
  if (!enabled || retained?.identity !== identity || scopeKey === null && retained?.getSnapshot().result != null) {
    retained?.retire();
    retained = null;
  }
  if (!enabled) return new HomeAnalyticsSlot(identity, scopeKey, false);
  if (!retained) retained = new HomeAnalyticsSlot(identity, scopeKey, enabled);
  return retained;
}

/** Verified page props select memory before rendering; a response can never establish reusable identity. */
export function useHomeAnalytics({ authUserId, activeProjectId, scopeKey, asOf }: {
  authUserId: string | null; activeProjectId: string | null; scopeKey: string | null; asOf?: string;
}) {
  const t = useTranslations('xAnalytics');
  const slot = useMemo(() => {
    const enabled = Boolean(authUserId && activeProjectId);
    const identity = JSON.stringify([authUserId, activeProjectId, scopeKey]);
    // Unknown SSR account data cannot cross mounts; an initial matching flight can still be shared.
    return selectSlot(identity, scopeKey, enabled);
  }, [authUserId, activeProjectId, scopeKey]);
  const snapshot = useSyncExternalStore(slot.subscribe, slot.getSnapshot, slot.getSnapshot);
  useEffect(() => { void slot.load(false, asOf); }, [slot, asOf]);
  useEffect(() => {
    slot.reportFailure(() => notify({ type: 'error', title: t('readFailed') }));
  }, [slot, snapshot.failed, t]);
  const refresh = useCallback(() => { void slot.load(true); }, [slot]);
  return { ...snapshot, refresh };
}
