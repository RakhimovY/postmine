'use client';

import { CalendarClock, Clock, FilePen, Repeat2, RotateCw, Trash2 } from 'lucide-react';
import { useLocale, useTranslations } from 'next-intl';
import { Button } from '@/components/ui/button';
import { useEffect, useState } from 'react';
import { EngagePostCardSkeleton } from '../engage/engage-post-card-skeleton';
import { EngagePostCard, type EngagePost } from '../engage/engage-post-card';
import type { ActionMenuItem } from '@/components/ui/dropdown-menu';
import { type ComposerPreview, composerPhotoAssetIds, partMedia, useComposerPreviews } from './composer-previews';
import { Masonry } from '@/components/ui/masonry';
import { EmptyState } from '@/components/ui/empty-state';
import { formatComposerScheduledAt } from './composer-model';
import type { ComposerEntry, ComposerListTab, ComposerScheduleTarget } from './composer-client';
import type { ComposerTab } from '@/lib/composer-drafts/contract';
import type { ComposerIdentity } from './composer-part';
import { ScheduleDialog } from './schedule-dialog';
import type { ComposerController } from './use-composer';
import { EntrySelectionToolbar, useEntrySelection } from './entry-selection';
import { createPortal } from 'react-dom';
import { useComposerListSlot } from './composer-list-slot';
import styles from './composer.module.css';
import { useInfiniteSentinel } from '../use-infinite-sentinel';
import { useRemixMenuItems } from './remix-menu';

const SKELETON_CARDS = 3;


function relativeLabel(iso: string, locale: string, now: number): string {
  const seconds = Math.round((new Date(iso).getTime() - now) / 1000);
  const format = new Intl.RelativeTimeFormat(locale, { numeric: 'auto', style: 'narrow' });
  const abs = Math.abs(seconds);
  if (abs < 60) return format.format(seconds, 'second');
  if (abs < 3600) return format.format(Math.round(seconds / 60), 'minute');
  if (abs < 86_400) return format.format(Math.round(seconds / 3600), 'hour');
  return format.format(Math.round(seconds / 86_400), 'day');
}

/**
 * CHANGE 79: the ONE bulk Reschedule (Scheduled only) for the composer lists and the Queue: the toolbar button and its
 * schedule dialog. `onDone` runs after a rescheduled batch (the caller leaves Select mode).
 */
export function BulkReschedule({ composer, chosen, onTimeZoneChange, onDone }: {
  composer: ComposerController; chosen: readonly ComposerEntry[]; onTimeZoneChange(timeZone: string): void; onDone(): void;
}) {
  const t = useTranslations('dashboard.composer.lists');
  const [open, setOpen] = useState(false);
  return <>
    <Button variant="secondary" size="S" disabled={chosen.length === 0} onClick={() => setOpen(true)} aria-label={t('reschedule', { count: chosen.length })} data-composer-bulk-reschedule="">
      <Clock size={14} aria-hidden="true" />({chosen.length})
    </Button>
    <ScheduleDialog
      open={open}
      title={t('rescheduleTitle', { count: chosen.length })}
      timeZone={composer.displayTimeZone}
      queue={composer}
      onTimeZoneChange={onTimeZoneChange}
      nextSlotLabel={composer.nextSlot?.label ?? null}
      onClose={() => setOpen(false)}
      onSubmit={async (target: ComposerScheduleTarget) => {
        const outcome = await composer.reschedule(chosen, target);
        if (outcome.kind === 'done') onDone();
        return outcome;
      }}
    />
  </>;
}



export function ComposerList({ composer, tab, identity, onTimeZoneChange }: {
  composer: ComposerController; tab: ComposerListTab; identity: ComposerIdentity; onTimeZoneChange(timeZone: string): void;
}) {
  const t = useTranslations('dashboard.composer.lists');
  const list = composer.lists[tab];
  // Infinite scroll: a next page reads while the bottom skeleton shows; the sentinel stays off until it settles.
  const [appending, setAppending] = useState(false);
  const loadNextPage = () => {
    setAppending(true);
    void composer.loadList(tab, true).finally(() => setAppending(false));
  };
  const sentinelRef = useInfiniteSentinel<HTMLDivElement>(Boolean(list.nextCursor) && !appending, loadNextPage, list.entries.length);
  const photos = useComposerPreviews(composerPhotoAssetIds(list.entries));
  const selection = useEntrySelection({ entries: list.entries, scope: tab, deleteEntry: composer.deleteEntry });
  const { selecting, selected, chosen, cancel: exitSelect } = selection;
  // CHANGE 90: the selection toolbar renders into the composer header (the slot); the header hides Edit queue while selecting.
  const slot = useComposerListSlot();
  const setSlotSelecting = slot?.setSelecting;
  useEffect(() => {
    setSlotSelecting?.(selecting);
    return () => setSlotSelecting?.(false);
  }, [selecting, setSlotSelecting]);

  const toolbarLabels = {
    select: t('select'), selected: t('selected', { count: chosen.length }), all: t('all'), none: t('none'),
    cancel: t('cancelSelect'), delete: t('delete'), confirm: t('confirm'),
    deleteAria: selection.confirming ? t('confirmDelete', { count: chosen.length }) : t('bulkDelete', { count: chosen.length }),
  };
  // The one shared toolbar: portalled into the composer header row when the header provides a slot (CHANGE 90); inline
  // for a list rendered without the composer header.
  const renderToolbar = (children?: React.ReactNode, disabled = false) => {
    const toolbar = <EntrySelectionToolbar selection={selection} className={styles.listToolbar} labels={toolbarLabels} disabled={disabled}>{children}</EntrySelectionToolbar>;
    if (!slot) return toolbar;
    return slot.element ? createPortal(toolbar, slot.element) : null;
  };
  // The header row keeps one shape on every list state: the toolbar (Select) is always rendered and disabled until the list has
  // entries to select. The skeleton, the retry and the empty state render inside the same list root, so nothing above moves.
  if (list.status === 'idle' || list.status === 'loading') {
    return (
      <div data-composer-list={tab} className={styles.listRoot} aria-busy="true" data-composer-list-loading>
        {renderToolbar(undefined, true)}
        <Masonry className={styles.listCards}>{Array.from({ length: SKELETON_CARDS }, (_, index) => <div key={index}><EngagePostCardSkeleton reply={false} /></div>)}</Masonry>
      </div>
    );
  }
  if (list.status === 'error') {
    return (
      <div data-composer-list={tab} className={styles.listRoot}>
        {renderToolbar(undefined, true)}
        <Button variant="secondary" size="S" onClick={() => void composer.loadList(tab)}>{t('retry')}</Button>
      </div>
    );
  }
  if (list.entries.length === 0) {
    return (
      <div data-composer-list={tab} className={styles.listRoot}>
        {renderToolbar(undefined, true)}
        <EmptyState title={t(`empty.${tab}`)} />
      </div>
    );
  }

  return (
    <div data-composer-list={tab} className={styles.listRoot}>
      {renderToolbar(tab === 'scheduled' ? <BulkReschedule composer={composer} chosen={chosen} onTimeZoneChange={onTimeZoneChange} onDone={exitSelect} /> : null)}
      <Masonry className={styles.listCards}>
        {list.entries.map((entry) => (
          <div key={entry.id} data-composer-card-wrap>
            <ComposerEngageCard
              composer={composer}
              entry={entry}
              tab={tab}
              identity={identity}
              selecting={selecting}
              selected={selected.has(entry.id)}
              onToggleSelected={() => selection.toggle(entry.id)}
              previews={photos.previews}
              previewsPending={photos.pendingIds}
            />
          </div>
        ))}
      </Masonry>
      {appending ? <Masonry aria-busy="true" data-composer-more-skeleton>{[0, 1].map((index) => <EngagePostCardSkeleton key={index} />)}</Masonry> : null}
      {list.nextCursor ? <div ref={sentinelRef} className={styles.moreSentinel} data-composer-more aria-hidden="true" /> : null}
    </div>
  );
}

/** The shared card's metric keys from a sent entry's stored X counters. A counter the provider did not give stays null: unknown, never zero. */
function publicMetricsOf(metrics: ComposerEntry['metrics']): EngagePost['public_metrics'] {
  return { reply_count: metrics?.replies ?? null, retweet_count: metrics?.reposts ?? null, like_count: metrics?.likes ?? null, bookmark_count: metrics?.bookmarks ?? null, impression_count: metrics?.views ?? null };
}

/** The X status id of a permalink (`https://x.com/<user>/status/<id>`); null without one. */
function postIdOf(permalink: string | null): string | null {
  return permalink?.match(/\/status\/([^/?#]+)/)?.[1] ?? null;
}

/** The entry as the shared engage card's blocks, one per shown part in order: each part's own text, media and pending-photo box under the account's identity. The stored counters belong to the root block only; no counter is invented for a later part. */
function entryBlocks(entry: ComposerEntry, identity: ComposerIdentity, at: string | null, previews: ReadonlyMap<string, ComposerPreview>, previewsPending: ReadonlySet<string>): { post: EngagePost; reserving: boolean }[] {
  // A part shows as a post when it carries text, a photo or a GIF; an entry with none keeps its first part (an empty card, as before).
  const shown = entry.parts.filter((part) => part.text.trim() !== '' || part.photos.length > 0 || part.gif !== null);
  const parts = shown.length > 0 ? shown : entry.parts.slice(0, 1);
  // The handle without its "@": the profile link is xProfileUrl(handle), and the identity line adds the "@" itself.
  const author = {
    id: null, username: identity.handle.replace(/^@/, '') || null, name: identity.name || null, profile_image_url: identity.avatarUrl ?? null,
    description: null, followers_count: null, friends_count: null, is_blue_verified: Boolean(identity.verified),
  };
  return parts.map((part, index) => ({
    post: {
      id: index === 0 ? entry.id : part.id,
      text: part.text.trim(),
      created_at: at,
      author,
      public_metrics: publicMetricsOf(index === 0 ? entry.metrics : undefined),
      media: partMedia(part, previews),
      entities: null,
      quoted_tweet: null,
      relevance: null,
    },
    // A photo whose preview is still in flight reserves the media box in its own part; a photo the server will not preview reserves nothing.
    reserving: part.photos.some((photo) => previewsPending.has(photo.assetId)),
  }));
}

/** A list and Queue card: the shared engage post card with no reply block and no metrics row. Its ⋮ menu carries the entry's actions. */
export function ComposerEngageCard({ composer, entry, tab, identity, selecting, selected, onToggleSelected, timeLabel: planTime, previews, previewsPending }: {
  composer: Pick<ComposerController, 'displayTimeZone' | 'deleteEntries' | 'retryPublish' | 'reuseEntry' | 'openEntry' | 'unschedule'>;
  entry: ComposerEntry;
  tab: ComposerTab;
  identity: ComposerIdentity;
  selecting: boolean;
  selected: boolean;
  onToggleSelected: () => void;
  /** The Queue day list's plan time; absent = the entry's scheduled time (Scheduled) or its relative time. */
  timeLabel?: string;
  /** The page's photo previews (`useComposerPreviews`) and the asset ids still waiting for theirs. */
  previews: ReadonlyMap<string, ComposerPreview>;
  previewsPending: ReadonlySet<string>;
}) {
  const t = useTranslations('dashboard.composer.lists');
  const locale = useLocale();
  // The unknown-metric copy is the one My Replies uses for the same five metrics (one source of wording).
  const metricT = useTranslations('dashboard.myReplies');
  const unknownMetricLabel = (metric: string) => metricT(`unknownMetrics.${metric}`);
  /** The relative time is measured once per mounted card, never during a later render. */
  const [now] = useState(() => Date.now());
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const failed = entry.status === 'failed';
  const opens = !selecting && !failed && (tab === 'drafts' || tab === 'scheduled');
  const at = (tab === 'sent' ? entry.sentAt : tab === 'scheduled' ? entry.scheduledAt : null) ?? entry.updatedAt;
  const timeLabel = planTime ?? (tab === 'scheduled' && entry.scheduledAt
    ? formatComposerScheduledAt(entry.scheduledAt, composer.displayTimeZone, locale, 'card')
    : relativeLabel((tab === 'sent' ? entry.sentAt : entry.updatedAt) ?? entry.updatedAt, locale, now));
  // The first press of Delete asks for confirmation and keeps the menu open (the select event is prevented); the second press deletes.
  const deleteItem: ActionMenuItem = {
    id: 'delete', label: confirmDelete ? t('confirm') : t('delete'), icon: <Trash2 size={16} />, tone: 'danger',
    onSelect: (event?: Event) => {
      if (!confirmDelete) { event?.preventDefault(); setConfirmDelete(true); return; }
      if (deleting) return;
      setDeleting(true);
      void composer.deleteEntries([entry]).finally(() => { setDeleting(false); setConfirmDelete(false); });
    },
  };
  // The Posted card's remix source is the root post on X (its permalink's status id) with the entry's whole text.
  const blocks = entryBlocks(entry, identity, at, previews, previewsPending);
  const root = blocks[0]!;
  const rootId = postIdOf(entry.permalink);
  const threadText = entry.parts.map((part) => part.text.trim()).filter((text) => text !== '').join('\n\n');
  const remixItems = useRemixMenuItems({ postId: rootId ?? '', text: threadText });
  // Posted (sent, not failed): the shared card owns Open post and Open profile; this card adds the remix items first and Reuse, Delete last.
  const posted = tab === 'sent' && !failed;
  const reuseItem: ActionMenuItem = { id: 'reuse', label: t('reuse'), icon: <Repeat2 size={16} />, onSelect: () => void composer.reuseEntry(entry) };
  const pendingBox = <div className={styles.engageMediaPending} aria-hidden="true" data-composer-media-pending />;
  // A failed publication may already be on X: never edited in place, only retried, reused or deleted.
  const items: ActionMenuItem[] = failed
    ? [
      { id: 'retry', label: t('retryPublish'), icon: <RotateCw size={16} />, onSelect: () => void composer.retryPublish(entry.id) },
      { id: 'reuse', label: t('reuseAsDraft'), icon: <Repeat2 size={16} />, onSelect: () => void composer.reuseEntry(entry) },
      deleteItem,
    ]
    : tab === 'drafts'
      ? [{ id: 'edit', label: t('editThread'), icon: <FilePen size={16} />, onSelect: () => void composer.openEntry(entry) }, deleteItem]
      : tab === 'scheduled'
        ? [
          { id: 'edit', label: t('edit'), icon: <FilePen size={16} />, onSelect: () => void composer.openEntry(entry) },
          { id: 'unschedule', label: t('unschedule'), icon: <CalendarClock size={16} />, onSelect: () => void composer.unschedule(entry) },
          deleteItem,
        ]
        : [];
  return (
    <div className={styles.engageCard} data-composer-card={entry.id} data-selected={selected || undefined} data-selecting={selecting || undefined} data-opens={opens || undefined}
      onClick={(event) => {
        // Buttons, links, inputs and the ⋮ menu (portalled, so its items bubble here too) keep their own action.
        if ((event.target as HTMLElement).closest('button, a, input, label, textarea, [role="menu"], [role="menuitem"]')) return;
        if (selecting) { onToggleSelected(); return; }
        if (opens) void composer.openEntry(entry);
      }}>
      <EngagePostCard post={root.post} thread={blocks.slice(1).map((block) => ({ post: block.post, footer: block.reserving ? pendingBox : undefined }))} now={now} showReply={false} showMetrics={entry.metrics != null} unknownMetricLabel={unknownMetricLabel} avatarUrl={identity.avatarUrl} timeLabel={timeLabel}
        leading={selecting ? <input type="checkbox" className={styles.engageCheck} checked={selected} onChange={onToggleSelected} aria-label={t('selectCard')} /> : undefined}
        menuActions={posted ? undefined : items} menuLead={posted && rootId ? remixItems : undefined} menuTail={posted ? [reuseItem, deleteItem] : undefined} permalink={posted ? entry.permalink : undefined}
        identityAction={failed ? <span className={styles.failedBadge} data-composer-failed-badge>{t('failedBadge')}</span> : undefined}
        footer={root.reserving ? pendingBox : undefined} />
    </div>
  );
}
