'use client';

import { useEffect, useRef, useState, type ReactNode } from 'react';
import dynamic from 'next/dynamic';
import { useTranslations } from 'next-intl';
import { useBusyPress } from '@/components/ui/use-busy-press';
import { notify } from '@/lib/toast';

// Load the sheet and its app styles only for local guests, before the server might restart.
const LocalXDialog = dynamic(() => import('./local-x-dialog'));

export type SetupState = 'setup' | 'missing' | 'unknown' | 'ready';

/** Shared by the local hero and sign-in form. A recheck never starts OAuth on its own. */
export function LocalXSetup({ onConfigured, children }: {
  onConfigured: () => void | Promise<void>;
  children: (check: () => void, busy: boolean) => ReactNode;
}) {
  const t = useTranslations('login.localX');
  const [state, setState] = useState<SetupState | null>(null);
  const request = useRef<AbortController | null>(null);
  useEffect(() => () => request.current?.abort(), []);

  const { busy, press } = useBusyPress(async () => {
    const controller = new AbortController();
    request.current = controller;
    let configured: boolean;
    try {
      const result = await fetch('/api/selfhost/x', { cache: 'no-store', signal: controller.signal });
      if (!result.ok) throw new Error();
      const data = await result.json();
      if (typeof data?.configured !== 'boolean') throw new Error();
      configured = data.configured;
    } catch {
      if (controller.signal.aborted) return;
      setState('unknown');
      notify({ type: 'error', title: t('unknownToast') });
      return;
    }
    if (controller.signal.aborted) return;
    if (!configured) {
      setState(state ? 'missing' : 'setup');
      if (state) notify({ type: 'error', title: t('missingToast') });
    } else if (state && state !== 'ready') {
      setState('ready');
    } else {
      setState(null);
      await onConfigured();
    }
  });

  return (
    <>
      {children(press, busy && !state)}
      <LocalXDialog
        state={state}
        busy={busy}
        onCheck={press}
        onClose={() => {
          request.current?.abort();
          setState(null);
        }}
      />
    </>
  );
}
