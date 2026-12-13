'use client';

import { useCallback, useEffect, useRef, type ReactNode } from 'react';
import { useTranslations } from 'next-intl';
import { dismissToast, notify } from '@/lib/toast';
import type { HomeAnalyticsHistory } from '@/lib/x-analytics/types';
import type { FeedViewer } from '../engage/reply-block';
import type { ComposerController } from '../composer/use-composer';
import { HomeAnalytics } from '../x-analytics/home-analytics';
import { HomeRecommendations } from './home-recommendations';
import { HomeTodayQueue } from './home-today-queue';
import { useHome, type HomeAddress, type HomeController, type HomeFailure, type HomeNavigationActivation } from './use-home';
import type { HomeClient } from './home-client';
import styles from './home.module.css';

 
export function HomeScreen({ authUserId, activeProjectId, initialHomeAnalyticsHistory, navigationActivation, viewer, composer, missionSlot, onOpenQueue, client, homeAddress }: {
  authUserId: string; activeProjectId: string; initialHomeAnalyticsHistory: HomeAnalyticsHistory; navigationActivation?: HomeNavigationActivation | null; viewer: Omit<FeedViewer, 'drafts'> & { name?: string | null; handle?: string | null };
  composer: ComposerController; missionSlot: ReactNode | null;
  onOpenQueue(): void; client?: HomeClient; homeAddress: HomeAddress;
}) {
  const t = useTranslations('dashboard.home');
  const controller = useRef<HomeController | null>(null);
  // Progress and draft failures keep ONE toast each whose Retry runs the recovery the section offered before. A failed read is raised by HomeRecommendations, which owns its Retry.
  const onFailure = useCallback((kind: HomeFailure) => {
    if (kind === 'read') return;
    const id = `dashboard-home-${kind}`;
    const retry = kind === 'progress' ? () => (controller.current?.view?.sources.some(source => source.retryable) ? controller.current?.retry() : controller.current?.activate())
      : kind === 'draft' ? () => controller.current?.retryDrafts() : null;
    notify(retry ? { type: 'error', id, title: t(`errors.${kind}`), duration: Infinity,
      action: { label: t('retry'), onClick: () => { dismissToast(id); void retry(); } } } : { type: 'error', title: t(`errors.${kind}`) });
  }, [t]);
  const home = useHome({ authUserId, activeProjectId, navigationActivation, client, onFailure, homeAddress });
  useEffect(() => { controller.current = home; });
  return <div className={styles.screen} data-home-screen>
    <HomeAnalytics key={JSON.stringify([authUserId, activeProjectId, initialHomeAnalyticsHistory?.scopeKey])} authUserId={authUserId} activeProjectId={activeProjectId}
      initialHistory={initialHomeAnalyticsHistory} missions={missionSlot} />
    <HomeRecommendations home={home} viewer={viewer} composer={composer} />
    <HomeTodayQueue key={JSON.stringify([authUserId, activeProjectId])} activation={home.active ? home.activation : 0} connectionRequired={home.notConnected || home.reconnectRequired}
      composer={composer} onOpenQueue={onOpenQueue} />
  </div>;
}
