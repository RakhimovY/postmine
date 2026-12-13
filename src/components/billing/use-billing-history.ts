'use client';




import { useEffect, useState } from 'react';
import { readBillingHistory, UNREAD_BILLING_HISTORY, type BillingHistoryRead } from './billing-state';

export function useBillingHistory(enabled: boolean): BillingHistoryRead | null {
  const [history, setHistory] = useState<BillingHistoryRead | null>(null);
  useEffect(() => {
    if (!enabled) return;
    const abort = new AbortController();
    void fetch('/api/polar/history', { signal: abort.signal })
      .then(async response => readBillingHistory(response.ok, await response.json().catch(() => null)))
      .catch(() => UNREAD_BILLING_HISTORY)
      .then(read => {
        if (!abort.signal.aborted) setHistory(read);
      });
    return () => abort.abort();
  }, [enabled]);
  return history;
}
