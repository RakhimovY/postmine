'use client';

import { useRef, useState } from 'react';
import { useTranslations } from 'next-intl';
import { Download } from 'lucide-react';
import { notify } from '@/lib/toast';
import type { ExportJsonResponse } from './contracts';
import { Button } from '@/components/ui/button';

/** The page's analytics data as one CSV: the daily file, one row per day. It is not an import input. */
export function ExportCsvButton({ query, onRefresh }: {
  query: string; onRefresh: () => void;
}) {
  const t = useTranslations('xAnalytics');
  const [busy, setBusy] = useState(false);
  const inFlight = useRef(false);
  const download = async () => {
    if (inFlight.current) return;
    inFlight.current = true; setBusy(true);
    try {
      const response = await fetch(`/api/x-analytics/export?${query}&type=daily`, { cache: 'no-store' });
      if (!response.ok || !response.headers.get('Content-Type')?.startsWith('text/csv')) {
        const json = await response.json() as ExportJsonResponse;
        if ('state' in json) { onRefresh(); return; }
        notify({ type: 'error', title: t('readFailed') });
        return;
      }
      const blob = await response.blob();
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = /filename="([^"]+)"/.exec(response.headers.get('Content-Disposition') ?? '')?.[1] ?? 'postmine-x-analytics.csv';
      anchor.click();
      setTimeout(() => URL.revokeObjectURL(url), 0);
    } catch {
      notify({ type: 'error', title: t('readFailed') });
    } finally { inFlight.current = false; setBusy(false); }
  };
  return <Button variant="secondary" size="S" aria-label={t('export')} disabled={busy} aria-busy={busy} onClick={() => void download()}>
    <Download size={16} />{t('export')}
  </Button>;
}
