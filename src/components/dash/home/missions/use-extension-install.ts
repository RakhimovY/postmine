'use client';

import { useEffect } from 'react';
import { useTranslations } from 'next-intl';
import { detectExtension } from '@/lib/extension-presence';
import { dismissToast, notify } from '@/lib/toast';
import { useOptionalAiCreditUsage } from '../../ai-credit-usage';
import type { MissionsRead, MissionsStore } from './missions-store';

const RECORD_URL = '/api/credits/missions/extension';
const INSTALL_FAILED_TOAST = 'home-missions-install';

/**
 * One install check episode per missions store, shared by every mounted Home card (the visible card and
 * any hidden tab copy). `running` is set synchronously before the first await, so the instances cannot
 * both start a check; `failing` gives one toast per continuous failure episode across all instances.
 */
type InstallEpisode = { armed: boolean; running: boolean; failing: boolean };
const episodes = new WeakMap<MissionsStore, InstallEpisode>();

function episodeOf(store: MissionsStore): InstallEpisode {
  let episode = episodes.get(store);
  if (!episode) {
    episode = { armed: true, running: false, failing: false };
    episodes.set(store, episode);
  }
  return episode;
}

/** Only a 2xx answer that says `recorded: true` counts; a refusal, an error status or a dropped request does not. */
async function recordInstall(): Promise<boolean> {
  try {
    const response = await fetch(RECORD_URL, { method: 'POST', cache: 'no-store' });
    if (!response.ok) return false;
    const body: unknown = await response.json();
    return typeof body === 'object' && body !== null && 'recorded' in body && body.recorded === true;
  } catch {
    return false;
  }
}



export function useExtensionInstallCheck(store: MissionsStore, read: MissionsRead): void {
  const t = useTranslations('dashboard.home.missions');
  const refreshBalance = useOptionalAiCreditUsage()?.refresh;
  const pending = read.status === 'ready'
    && read.model.missions.some((mission) => mission.id === 'install_extension' && mission.state === 'pending');

  useEffect(() => {
    const episode = episodeOf(store);
    const check = () => {
      if (!pending || !episode.armed || episode.running) return;
      episode.running = true;
      const fail = () => {
        episode.armed = true;
        if (episode.failing) return;
        episode.failing = true;
        notify({ type: 'error', id: INSTALL_FAILED_TOAST, title: t('installFailed') });
      };
      void (async () => {
        try {
          if (!await detectExtension()) return;
          episode.armed = false;
          if (!await recordInstall()) { fail(); return; }
          if (episode.failing) {
            episode.failing = false;
            dismissToast(INSTALL_FAILED_TOAST);
          }
          store.refreshAfter('install_extension');
          void refreshBalance?.();
        } catch {
          fail();
        } finally {
          episode.running = false;
        }
      })();
    };
    const onReturn = () => {
      if (document.visibilityState === 'hidden') return;
      episode.armed = true;
      check();
    };
    check();
    window.addEventListener('focus', onReturn);
    document.addEventListener('visibilitychange', onReturn);
    return () => {
      window.removeEventListener('focus', onReturn);
      document.removeEventListener('visibilitychange', onReturn);
    };
  }, [pending, read, store, refreshBalance, t]);
}
