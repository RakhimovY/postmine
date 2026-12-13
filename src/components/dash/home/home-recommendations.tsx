'use client';

import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { useTranslations } from 'next-intl';
import { CheckCircle2, MessageCircle, Radar, TrendingUp } from 'lucide-react';
import { EngagePostCardSkeleton } from '../engage/engage-post-card-skeleton';
import { InfoHint } from '@/components/ui/info-hint';
import { Button } from '@/components/ui/button';
import { dismissToast, notify } from '@/lib/toast';
import { xConnectUrl } from '@/components/connections/connect-shared';
import { EndSessionForXReconnect } from '@/components/connections/end-session-for-x-reconnect';
import { Masonry } from '@/components/ui/masonry';
import { orderHomeCardsForPresentation } from '@/lib/home/presentation';
import type { FeedViewer } from '../engage/reply-block';
import type { ComposerController } from '../composer/use-composer';
import { HomeReplyCard } from './home-reply-card';
import { useHomeFreshCards } from './home-fresh-cards';
import { homeListLoading, type HomeController } from './use-home';
import styles from './home.module.css';
import sectionTitle from './section-title.module.css';

export function HomeRecommendations({ home, viewer, composer }: {
  home: HomeController; viewer: Omit<FeedViewer, 'drafts'> & { name?: string | null; handle?: string | null };
  composer: ComposerController;
}) {
  const t = useTranslations('dashboard.home');
  const id = useId();
  const region = useRef<HTMLElement>(null);
  const { view } = home;
  const freshCards = useHomeFreshCards({ composer, viewer, connected: !home.notConnected && !home.reconnectRequired });
  const [shownCards, setShownCards] = useState<ReturnType<typeof orderHomeCardsForPresentation>>([]);
  const fresh = useMemo(() => view ? orderHomeCardsForPresentation(view.cards) : null, [view]);
  // Display priority is independent of the server's immutable exposure/admission positions.
  // A refresh can publish an empty or absent view for a moment: while it is in flight the cards already on screen stay (same ids, no remount, no blank frame).
  const cards = fresh && (fresh.length > 0 || !home.busy) ? fresh : home.busy ? shownCards : [];
  if (cards.length > 0 && cards !== shownCards) setShownCards(cards);
   
  const signals = cards.filter((card) => card.kind === 'reply');
  const completed = view?.attempt?.allHandled === true;
  const loading = homeListLoading(home);
  const empty = view?.attempt?.status === 'empty' && !completed && !loading;
  const stopped = home.listSettled && view?.attempt?.pending === true && !loading;
  const zeroCardRetry = !loading && cards.length === 0 && !completed && !empty && view?.attempt != null;
  // Skip the retained frame before attach. A hidden mount can become active without a new ENTRY.
  const [hasBeenActive, setHasBeenActive] = useState(home.active);
  if (home.active && !hasBeenActive) setHasBeenActive(true);
  const retryable = view?.sources.filter(source => source.retryable) ?? [];
  const sourceRetry = !home.failed && (home.listSettled || home.continuing)
    && view?.readiness !== 'waiting_for_zone' && retryable.length > 0;
  const recover = sourceRetry ? home.retry : home.failed || zeroCardRetry ? home.activate : null;
  const mentionsUnavailable = sourceRetry && view?.cards.length === 0 && retryable.length === 1
    && retryable[0].source === 'mentions' && retryable[0].status === 'unavailable';
   
  useEffect(() => {
    if (!hasBeenActive || !recover) return;
    const id = sourceRetry ? 'dashboard-home-progress' : 'dashboard-home-read';
    const title = mentionsUnavailable ? t('mentionsUnavailable') : t(sourceRetry ? 'errors.progress' : 'errors.read');
    notify({ type: mentionsUnavailable ? 'info' : 'error', id, title, duration: Infinity,
      action: { label: t('retry'), onClick: () => { void recover(); } } });
    return () => dismissToast(id);
  }, [hasBeenActive, recover, sourceRetry, mentionsUnavailable, home.activation, t]);
  const dismiss = async (index: number) => {
    const card = signals[index];
    if (!card) return;
    const next = signals[index + 1]?.cardId ?? signals[index - 1]?.cardId;
    const hadFocus = region.current?.querySelector(`[data-home-card="${card.cardId}"]`)?.contains(document.activeElement);
    if (await home.dismiss(card) && hadFocus) requestAnimationFrame(() => {
      const target = (next ? region.current?.querySelector<HTMLElement>(`[data-home-card="${next}"]`) : null) ?? region.current;
      target?.focus();
    });
  };
  // Same connect URL as the connection card: one consent, returning to this page.
  const connectX = () => {
    const next = `${window.location.pathname}${window.location.search}`;
    window.location.assign(xConnectUrl(next));
  };
  return <section className={styles.recommendations} ref={region} tabIndex={-1} aria-labelledby={`${id}-title`} data-home-recommendations>
    <div className={styles.sectionHeading}>
      <div className={styles.headingGroup}>
        <h2 className={sectionTitle.title} id={`${id}-title`}>{t('signals')}</h2>
        <InfoHint label={t('feedTooltip')} />
      </div>
    </div>
    {signals.length > 0 || loading || freshCards.count > 0 ? <Masonry aria-busy={loading || undefined}>
      {signals.map((card, index) => card.kind === 'reply' ? <HomeReplyCard key={card.cardId} card={card} home={home} viewer={viewer} onDismiss={() => void dismiss(index)} /> : null)}
      {freshCards.elements}
      {loading ? <div key="pending-first" data-home-pending><EngagePostCardSkeleton reply /></div> : null}
      {loading ? <div key="pending-second" data-home-pending><EngagePostCardSkeleton reply /></div> : null}
    </Masonry> : null}
    {completed || empty || view?.attempt === null && !loading && view?.readiness === 'available' ? <div className={styles.learning}>
      <h3>{completed ? t('caughtUp') : empty ? t('emptyTitle') : t('learningTitle')}</h3><p>{completed ? t('caughtUpDescription') : empty ? t('emptyDescription') : t('learningDescription')}</p>
      <ul>{[{ key: 'mentions', Icon: MessageCircle }, { key: 'own', Icon: TrendingUp }, { key: 'niche', Icon: Radar }].map(({ key, Icon }) => <li key={key}>{completed ? <CheckCircle2 size={16} aria-hidden /> : <Icon size={16} aria-hidden />}<span>{t(`learning.${key}`)}</span></li>)}</ul>
    </div> : null}
    {home.reconnectRequired ? <EndSessionForXReconnect /> : null}
    {home.notConnected ? <div className={styles.learning} data-home-connect>
      <h3>{t('notConnectedTitle')}</h3><p>{t('notConnectedDescription')}</p>
      <Button variant="cta" type="button" onClick={connectX}><span>{t('connectX')}</span></Button>
    </div> : null}
    {stopped && cards.length > 0 ? <div className={styles.sectionHeading} data-home-still-preparing>
      <span>{t('stillPreparing')}</span>
      <Button variant="secondary" type="button" disabled={home.busy} loading={home.busy} onClick={() => void home.activate()}>{t('refresh')}</Button>
    </div> : null}
  </section>;
}
