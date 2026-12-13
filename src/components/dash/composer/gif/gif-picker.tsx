'use client';

import { Popover } from '@base-ui/react/popover';
import { Button } from '@/components/ui/button';
import { X } from 'lucide-react';
import { AI_ICONS } from '../ai/ai-icons';
import { useTranslations } from 'next-intl';
import { useEffect, useRef, useState } from 'react';
import { Hint } from '@/components/ui/tooltip';
import type { ComposerGif } from '@/lib/composer-drafts/contract';
import { isKlipyMediaUrl } from '@/lib/klipy-hosts';
import { notify } from '@/lib/toast';
import { KlipyFeed, type KlipyFeedState, type KlipyFetch } from './klipy-feed';
import composerStyles from '../composer.module.css';
import styles from './gif.module.css';
import { Skeleton } from '@/components/ui/skeleton';
import { useInfiniteSentinel } from '../../use-infinite-sentinel';

export const GIF_SEARCH_DEBOUNCE_MS = 300;

/**
 * The picker's feed: trending on open, torn down on close. Every query change invalidates the
 * shown results and anything in flight AT ONCE; only the network call for it waits for the pause.
 */
export function useKlipyFeed(open: boolean, query: string, apiKey: string | undefined, fetchImpl?: KlipyFetch) {
  const [state, setState] = useState<KlipyFeedState | null>(null);
  const feed = useRef<KlipyFeed | null>(null);
  const started = useRef(false);

  useEffect(() => {
    if (!open) return;
    const instance = new KlipyFeed(apiKey, setState, fetchImpl);
    feed.current = instance;
    started.current = false;
    return () => {
      instance.dispose();
      feed.current = null;
      setState(null);
    };
  }, [apiKey, fetchImpl, open]);

  useEffect(() => {
    const instance = feed.current;
    if (!open || !instance) return;
    // The first open asks for trending at once; a typed query waits for the pause.
    if (!started.current) {
      started.current = true;
      instance.start(query);
      return;
    }
    instance.reset(query);
    const timer = setTimeout(() => instance.start(query), GIF_SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [open, query]);

  return { state, loadMore: () => feed.current?.loadMore(), retry: () => feed.current?.start(query) };
}



export function GifPicker({ blockedReason, onPick, apiKey = process.env.NEXT_PUBLIC_KLIPY_API_KEY, fetchImpl, side = 'bottom', align = 'end', width = 352, mobileWidth = width, open: controlledOpen, onOpenChange, anchor, hideTrigger = false }: {
  blockedReason: string | null;
  onPick: (gif: ComposerGif) => void;
  apiKey?: string;
  fetchImpl?: KlipyFetch;
  side?: 'top' | 'bottom';
  align?: 'start' | 'end';
  width?: number;
  mobileWidth?: number;
  /** Controlled open (the phone ⋯ menu opens the picker without its row button). */
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  /** The element the popover positions against when there is no row trigger. */
  anchor?: Element | null;
  hideTrigger?: boolean;
}) {
  const t = useTranslations('dashboard.composer');
  const [localOpen, setLocalOpen] = useState(false);
  const open = controlledOpen ?? localOpen;
  const setOpen = (next: boolean) => { if (controlledOpen === undefined) setLocalOpen(next); onOpenChange?.(next); };
  const [query, setQuery] = useState('');
  const { state, loadMore, retry } = useKlipyFeed(open, query, apiKey, fetchImpl);
  const errorEpisode = useRef(false);
  const blocked = blockedReason !== null;
  const nextPageReady = state?.status === 'ready' && state.hasNext && !state.loadingMore;
  const sentinelRef = useInfiniteSentinel<HTMLDivElement>(nextPageReady, () => { errorEpisode.current = false; loadMore(); }, state?.items.length);

  const errorText = state?.error === 'missing_key'
    ? t('gif.missingKey')
    : state?.error === 'rate_limited'
      ? t('gif.rateLimited')
      : state?.error === 'unavailable' ? t('gif.unavailable') : null;

  useEffect(() => {
    if (!open || (state?.status === 'ready' && !state.error)) errorEpisode.current = false;
    if (open && errorText && !errorEpisode.current) {
      errorEpisode.current = true;
      notify({ type: 'error', title: errorText });
    }
  }, [errorText, open, state]);

  return (
    <Popover.Root open={open} onOpenChange={(next) => { if (!blocked || !next) setOpen(next); if (!next) setQuery(''); }}>
      <span className={composerStyles.toolSlot}>
      {hideTrigger ? null : <Hint label={blockedReason ?? t('toolbar.gif')} disabled={open}>
        <Popover.Trigger
          render={<Button variant="tool" aria-label={t('toolbar.gif')} aria-disabled={blocked || undefined} data-composer-tool="gif" />}
        >
          <AI_ICONS.gif />
        </Popover.Trigger>
      </Hint>}
      </span>
      <Popover.Portal>
        <Popover.Positioner side={side} align={align} sideOffset={8} collisionPadding={8} className={composerStyles.positioner} anchor={anchor ?? undefined}>
          <Popover.Popup className={`${composerStyles.popover} ${styles.picker}`} style={{ '--picker-width': `${width}px`, '--picker-mobile-width': `${mobileWidth}px` } as React.CSSProperties} aria-label={t('gif.label')} data-composer-gif-picker>
            <input
              type="search"
              className={styles.search}
              placeholder={t('gif.search')}
              aria-label={t('gif.search')}
              value={query}
              onChange={(event) => { errorEpisode.current = false; setQuery(event.currentTarget.value); }}
              data-composer-gif-search
            />
            <div className={styles.results} data-composer-gif-results>
              {state?.status === 'error' ? (
                <button type="button" className={styles.loadMore} onClick={() => { errorEpisode.current = false; retry(); }}>{t('gif.retry')}</button>
              ) : state?.status === 'ready' && state.items.length === 0 ? (
                <p className={styles.empty}>{t('gif.none')}</p>
              ) : (
                <div className={styles.masonry}>
                  {(state?.status === 'ready' ? state.items : []).map((gif) => (
                    <button
                      key={gif.id}
                      type="button"
                      className={styles.result}
                      style={{ aspectRatio: `${gif.width} / ${gif.height}` }}
                      onClick={() => { setOpen(false); setQuery(''); onPick(gif); }}
                      data-composer-gif-result
                    >
                      {/* eslint-disable-next-line @next/next/no-img-element -- KLIPY media host, rendered as delivered */}
                      <img src={gif.previewUrl} alt="" loading="lazy" className={styles.resultImage} />
                    </button>
                  ))}
                  {state?.status !== 'ready' ? Array.from({ length: 8 }, (_, index) => (
                    <Skeleton key={index} className={styles.resultSkeleton} height={90 + (index % 3) * 30} />
                  )) : null}
                  {state?.status === 'ready' && state.loadingMore ? Array.from({ length: 4 }, (_, index) => (
                    <Skeleton key={`more-${index}`} className={styles.resultSkeleton} height={90 + (index % 3) * 30} />
                  )) : null}
                </div>
              )}
              {state?.status === 'ready' && state.hasNext ? <div ref={sentinelRef} className={composerStyles.moreSentinel} data-composer-gif-more={state.items.length} aria-hidden="true" /> : null}
            </div>
            <div className={styles.attribution} data-composer-gif-attribution>{t('gif.poweredBy')}</div>
          </Popover.Popup>
        </Popover.Positioner>
      </Popover.Portal>
    </Popover.Root>
  );
}

/**
 * The part's chosen GIF: one tile with × and the "KLIPY" badge. A stored GIF whose URLs are off
 * the KLIPY media hosts renders a neutral tile, reports one toast and never requests the image.
 */
export function GifTile({ gif, readOnly, onRemove }: { gif: ComposerGif; readOnly: boolean; onRemove: () => void }) {
  const t = useTranslations('dashboard.composer.gif');
  const valid = isKlipyMediaUrl(gif.url) && isKlipyMediaUrl(gif.previewUrl);
  const reported = useRef<string | null>(null);
  useEffect(() => {
    const identity = `${gif.id}:${gif.url}:${gif.previewUrl}`;
    if (valid) { reported.current = null; return; }
    if (reported.current === identity) return;
    reported.current = identity;
    notify({ type: 'error', title: t('invalid') });
  }, [gif.id, gif.url, gif.previewUrl, valid, t]);
  return (
    <div className={styles.tile} data-composer-gif={valid ? 'ok' : 'invalid'} style={valid ? { aspectRatio: `${gif.width} / ${gif.height}` } : undefined}>
      {valid ? (
        <img src={gif.previewUrl} alt="" className={styles.tileImage} />
      ) : <span className={styles.tileEmpty} aria-hidden="true"><AI_ICONS.gif size={24} /></span>}
      {valid ? <span className={styles.badge}>KLIPY</span> : null}
      {readOnly ? null : (
        <Hint label={t('remove')}>
          <button type="button" className={styles.remove} aria-label={t('remove')} onClick={onRemove} data-composer-gif-remove>
            <X size={15} aria-hidden="true" />
          </button>
        </Hint>
      )}
    </div>
  );
}
