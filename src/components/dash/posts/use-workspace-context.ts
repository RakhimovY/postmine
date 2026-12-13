'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslations } from 'next-intl';

import { notify } from '@/lib/toast';

export type WorkspaceContext = {
  projectUrl: string;
  xConnection: {
    connected: boolean;
    author: {
      name: string;
      handle: string;
      xAvatarUrl: string | null;
    };
  };
};

export type WorkspaceContextController = {
  status: 'loading' | 'ready' | 'error';
  data: WorkspaceContext | null;
  refetch: () => void;
};

type WorkspaceContextResult = { request: string; data: WorkspaceContext | null };

export function useWorkspaceContext(activeProjectId: string, profileRevision = 0): WorkspaceContextController {
  const t = useTranslations('dashboard.columns.agents');
  const errorMessage = t('error');
  const [result, setResult] = useState<WorkspaceContextResult | null>(null);
  const [revision, setRevision] = useState(0);
  const errorEpisode = useRef(false);
  const refetch = useCallback(() => setRevision((value) => value + 1), []);
  const request = `${activeProjectId}:${profileRevision}:${revision}`;

  useEffect(() => {
    const controller = new AbortController();
    void (async () => {
      try {
        const response = await fetch(`/api/projects/workspace-context?project=${activeProjectId}`, {
          signal: controller.signal,
        });
        if (!response.ok) throw new Error(String(response.status));
        const next = await response.json() as WorkspaceContext;
        if (controller.signal.aborted) return;
        setResult({ request, data: next });
        errorEpisode.current = false;
      } catch {
        if (controller.signal.aborted) return;
        setResult({ request, data: null });
        if (!errorEpisode.current) {
          notify({ type: 'error', title: errorMessage });
          errorEpisode.current = true;
        }
      }
    })();
    return () => controller.abort();
  }, [activeProjectId, errorMessage, request]);

  if (result?.request !== request) return { status: 'loading', data: null, refetch };
  return result.data
    ? { status: 'ready', data: result.data, refetch }
    : { status: 'error', data: null, refetch };
}
