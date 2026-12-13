'use client';

import { createContext, useContext, useEffect, useState } from 'react';
import { useLocale } from 'next-intl';
import { createBrowserSupabase } from '@/lib/services/supabase';

export type LandingCtaState =
  | { status: 'resolving' }
  | { status: 'guest' }
  | { status: 'authenticated'; projectUrl: string | null }
  | { status: 'unavailable' };


type ProjectsProjection = {
  projects?: Array<{ id: string; url: string | null }>;
  defaultProjectId?: string | null;
};

const LandingCtaContext = createContext<LandingCtaState | null>(null);

export function LandingCtaStateProvider({ children }: { children: React.ReactNode }) {
  const locale = useLocale();
  const [state, setState] = useState<LandingCtaState>({ status: 'resolving' });

  useEffect(() => {
    let active = true;
    void (async () => {
      let hasSession = false;
      try {
        const { data } = await createBrowserSupabase().auth.getSession();
        hasSession = Boolean(data.session && !data.session.user.is_anonymous);
      } catch {
        if (active) setState({ status: 'guest' });
        return;
      }
      if (!active) return;
      if (!hasSession) {
        setState({ status: 'guest' });
        return;
      }
      try {
        const response = await fetch(`/api/projects?locale=${locale}`, {
          headers: { accept: 'application/json' },
        });
        if (response.status === 401) {
          if (active) setState({ status: 'guest' });
          return;
        }
        if (!response.ok) throw new Error('landing_cta_projection_failed');
        const projection = await response.json() as ProjectsProjection;
        if (!active) return;
        const projects = projection.projects ?? [];
        const project = projects.find(({ id }) => id === projection.defaultProjectId) ?? projects[0];
        setState({
          status: 'authenticated',
          projectUrl: project?.url ?? null,
        });
      } catch {
        if (active) setState({ status: 'unavailable' });
      }
    })();
    return () => {
      active = false;
    };
  }, [locale]);

  return <LandingCtaContext.Provider value={state}>{children}</LandingCtaContext.Provider>;
}

export function useLandingCtaState() {
  return useContext(LandingCtaContext);
}
