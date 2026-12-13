'use client';

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { useLocale, useTranslations } from 'next-intl';
import { List } from 'lucide-react';
import { Appointment01Icon } from '@/components/ui/appointment-01-icon';
import { DashPageAction, DashPageSlot } from '../dash-app-shell';
import { formatInTimeZone } from 'date-fns-tz';
import { notify } from '@/lib/toast';
import { ColumnTabs } from '@/components/ui/column-tabs';
import { SegmentedToggle } from '@/components/ui/segmented-toggle';
import { BulkReschedule, ComposerEngageCard } from '../composer/composer-lists';
import { composerPhotoAssetIds, useComposerPreviews } from '../composer/composer-previews';
import { Masonry } from '@/components/ui/masonry';
import { QueueCalendarFrame, QueueLoadingRegion, QueueRowLoading, useQueueGridLabels } from './queue-loading';
import { queueCalendarMode, queueLoadingShape, queueRange } from './queue-projection';
import { EmptyState } from '@/components/ui/empty-state';
import { createComposerClient } from '../composer/composer-client';
import type { ComposerTab } from '@/lib/composer-drafts/contract';
import type { ShellQueueCounts, ShellQueueLayout } from '@/lib/dashboard/shell-list-shape';
import type { QueueSchedule } from '@/lib/queue/contract';
import { expandSlots, initialQueueSchedule } from '@/lib/queue/schedule-model';
import type { ComposerController } from '../composer/use-composer';

import { EntrySelectionToolbar, useEntrySelection } from '../composer/entry-selection';
import type { ComposerIdentity } from '../composer/composer-part';
import { planDayKey, planTimeLabel, todayKey } from '../posts-workspace/calendar/plan-display';
import type { ScheduleClient } from '../posts-workspace/calendar/schedule-client';
import type { PlanView } from '../posts-workspace/calendar/schedule-contract';
import type { PostsWorkspaceCalendarMode } from '../posts/workspace-contract';
import { queueClient } from './queue-client';
import { QueueEdit } from './queue-edit';
import { QueueTimezonePicker } from './queue-pickers';
import { QueueEmptySlot, groupQueueSlots, queueDayKeys } from './queue-slots';
import { ScheduleWriter, scheduleFailureKey, type ScheduleValue } from './schedule-writer';
import styles from './queue.module.css';
import { useQueueLists } from './use-queue-lists';
import { EditQueueButton } from './edit-queue-button';
import { SHORT_MEMORY_MS, RetiredTabRead, useTabMemory, useTabMemoryGeneration } from '../tab-memory';
import { Button } from '@/components/ui/button';

const tabs: readonly ComposerTab[] = ['scheduled', 'drafts', 'sent', 'failed'];
const noAcknowledgements = () => 0;
const subscribeNone = () => () => undefined;
type ProjectionStamp = { getter: () => number; version: number; range: { fromUtc: string; toUtc: string }; refresh: number; client: ScheduleClient; projectId: string };
/** `scheduled`: whether a saved schedule existed when the read was requested (an unsaved seed has no server rows yet). */
type SlotStamp = ProjectionStamp & { scheduled: boolean };
type SlotRows = readonly { at: string }[];

/** Queue's only list/count source is the canonical Composer client, including Failed. */
export function QueueSection({ client, projectId, timeZone, author, composer, selectedDay, mode, status, isPhone = false, onSelectDay, onSelectMode, onSelectStatus, initialCounts = null, initialLayout = null, active = true }: {
  client: ScheduleClient; projectId: string; timeZone: string;
  author: { name: string | null; handle: string | null; avatarUrl: string | null };
  composer: ComposerController | null; selectedDay: string | null; mode: PostsWorkspaceCalendarMode; isPhone?: boolean;
  onSelectDay(day: string): void; onSelectMode(mode: PostsWorkspaceCalendarMode): void;
  /** The addressed tab (`?status=`), owned by the posts location so a reload keeps it. */
  status: ComposerTab; onSelectStatus(status: ComposerTab): void;
  /** The server's tab counts for the first frame (null = unknown). */
  initialCounts?: ShellQueueCounts | null;
  /** The server's Queue layout for the first frame (null = unreadable on the server: the client reads it, read-only). */
  initialLayout?: ShellQueueLayout | null;
  active?: boolean;
}) {
  const t = useTranslations('dashboard.queue');
  const composerToast = useTranslations('dashboard.composer.toast');
  const locale = useLocale();
  const memory = useTabMemory();
  const layoutGeneration = useTabMemoryGeneration(memory, 'queue-layout');
  const slotsGeneration = useTabMemoryGeneration(memory, 'queue-slots');
  const [composerClient] = useState(() => createComposerClient());
  const [openedAt] = useState(() => Date.now());
  const tab = status;
  const { pages, counts, loadList } = useQueueLists(composerClient, tab, composer, initialCounts, active);
  const getter = composer?.getDataVersion ?? noAcknowledgements;
  const dataVersion = composer?.dataVersion ?? 0;
  // The owner's saved schedule when the server read it; otherwise null until the lane opens (or the seed is known).
  const [value, setValue] = useState<ScheduleValue | null>(() => (initialLayout?.saved ? { rows: initialLayout.schedule.rows, timeZone: initialLayout.schedule.timeZone } : null));
  // False during SSR and hydration, true once the client has mounted. The server snapshot is never used for a zone or a save.
  const mounted = useSyncExternalStore(subscribeNone, () => true, () => false);
  // Used only when the server gave no layout: a read-only GET (never a save) answers the saved schedule or the seed.
  const [fetched, setFetched] = useState<{ schedule: QueueSchedule | null; seed: string | null } | null>(() => memory?.peek('queue-layout') ?? null);
  const savedSchedule: QueueSchedule | null = fetched ? fetched.schedule : initialLayout?.saved ? initialLayout.schedule : null;
  // A read replaces the server's original seed; acknowledged schedule writes remain in the writer lane.
  const seedText: string | null = fetched ? fetched.schedule === null ? fetched.seed : null : initialLayout?.saved === false ? initialLayout.seed : null;
  // Drawn in the display zone once mounted: that is the zone the first save writes, so the save never changes what is on screen.
  const seedSchedule = useMemo<ScheduleValue | null>(() => (seedText !== null && mounted ? { rows: initialQueueSchedule(seedText), timeZone } : null), [seedText, mounted, timeZone]);
  const [saving, setSaving] = useState(false);
  const [scheduleFailed, setScheduleFailed] = useState(false);
  const [scheduleReadAttempt, setScheduleReadAttempt] = useState(0);
  const [writer, setWriter] = useState<ScheduleWriter | null>(null);
  const writerRef = useRef<ScheduleWriter | null>(null);
  useEffect(() => () => writerRef.current?.dispose(), []);
  const [editOpen, setEditOpen] = useState(false);
  const [slotRead, setSlotRead] = useState<{ stamp: SlotStamp; slots: { at: string; label: string }[] | null; failed: boolean } | null>(null);
  const [calendarRead, setCalendarRead] = useState<{ stamp: ProjectionStamp; plans: readonly PlanView[]; failed: boolean } | null>(null);
  const [refresh, setRefresh] = useState(0);
  const [revealed, setRevealed] = useState(false);
  const pendingSave = useRef(saving);
  useLayoutEffect(() => { pendingSave.current = saving; }, [saving]);
  // What the Queue draws: the owner's saved schedule, or the unsaved seed once mounted. Null = the layout is not known yet.
  const schedule = value ?? seedSchedule;
  const zone = schedule?.timeZone ?? timeZone;
  const scheduleReady = value !== null;
  const day = selectedDay ?? todayKey(new Date(), zone);
  const identity: ComposerIdentity = { name: author.name ?? '', handle: author.handle ?? '', avatarUrl: author.avatarUrl, initials: (author.name ?? author.handle ?? 'P').slice(0, 1) };


  const reload = useCallback(() => {
    if (!active) return;
    memory?.invalidate('queue-layout', 'queue-slots', 'queue-calendar');
    void loadList(tab); setRefresh((current) => current + 1);
  }, [active, loadList, tab, memory]);
  useEffect(() => {
    if (!active) return;
    let current = true;
    const read = () => queueClient.layout();
    (memory ? memory.read('queue-layout', [], SHORT_MEMORY_MS, read) : read()).then((next) => {
      if (!current || pendingSave.current || memory?.active === false) return;
      setFetched(next); setScheduleFailed(false);
    }).catch((error) => {
      if (current && !(error instanceof RetiredTabRead)) { setScheduleFailed(true); notify({ type: 'error', title: t('loadFailed'), id: 'queue-schedule-load' }); }
    });
    return () => { current = false; };
  }, [active, initialLayout, scheduleReadAttempt, t, memory, layoutGeneration]);

  const range = useMemo(() => queueRange({ mode, day, isPhone, todayDay: todayKey(new Date(), zone) }), [day, mode, zone, isPhone]);
  const committed = useRef({ getter, range, refresh, client, projectId });
  useLayoutEffect(() => { committed.current = { getter, range, refresh, client, projectId }; }, [getter, range, refresh, client, projectId]);
  const alive = useRef(true);
  useLayoutEffect(() => {
    alive.current = true;
    return () => { alive.current = false; };
  }, []);
  const currentVersion = getter();
  const knownSlots = memory?.peek<{ at: string; label: string }[]>('queue-slots', [range.fromUtc, range.toUtc]);
  const cachedSlots = useMemo(() => knownSlots?.filter((slot) => Date.parse(slot.at) > openedAt) ?? null, [knownSlots, openedAt]);
  const slotsCurrent = slotRead?.stamp.getter === getter && slotRead.stamp.version === currentVersion && slotRead.stamp.scheduled === scheduleReady
    && slotRead.stamp.range === range && slotRead.stamp.refresh === refresh && slotRead.stamp.client === client && slotRead.stamp.projectId === projectId;
  const calendarCurrent = calendarRead?.stamp.getter === getter && calendarRead.stamp.version === currentVersion
    && calendarRead.stamp.range === range && calendarRead.stamp.refresh === refresh && calendarRead.stamp.client === client && calendarRead.stamp.projectId === projectId;
  // Until the first saved read answers, an unsaved seed's slots come from the seed itself: nothing is read before its first save.
  const useSeedSlots = seedSchedule !== null && slotRead?.stamp.scheduled !== true;
  const seedSlots = useMemo<SlotRows>(() => {
    if (!seedSchedule) return [];
    const now = new Date().getTime();
    return expandSlots(seedSchedule.rows, seedSchedule.timeZone, range.fromUtc, range.toUtc).filter((at) => Date.parse(at) > now).map((at) => ({ at }));
  }, [seedSchedule, range]);
  const slots: SlotRows | null = useSeedSlots ? seedSlots : slotsCurrent ? slotRead.slots : cachedSlots;
  const slotsReady = useSeedSlots || slotsCurrent || cachedSlots !== null;
  // The slots the Scheduled list may draw as settled: the seed's before the first save; after it, the saved schedule's read or its cache.
  const slotsSettled = scheduleReady ? slotsCurrent || cachedSlots !== null : slotsReady;
  const slotsFailed = !useSeedSlots && slotsCurrent && slotRead.failed;
  const plans = calendarCurrent ? calendarRead.plans : [];
  const calendarLoading = !calendarCurrent;
  const calendarFailed = calendarCurrent && calendarRead.failed;
  useEffect(() => {
    if (!active) return;
    // An unsaved seed has no server rows until its first save: nothing is read for it before then.
    if (seedText !== null && !scheduleReady) return;
    let current = true;
    const stamp: SlotStamp = { getter, version: getter(), range, refresh, client, projectId, scheduled: scheduleReady };
    const valid = () => alive.current && current && committed.current.getter === getter && getter() === stamp.version
      && committed.current.range === range && committed.current.refresh === refresh
      && committed.current.client === client && committed.current.projectId === projectId;
    const read = () => queueClient.slots(range.fromUtc, range.toUtc);
    (memory ? memory.read('queue-slots', [range.fromUtc, range.toUtc], SHORT_MEMORY_MS, read) : read()).then((next) => {
      if (!valid()) return;
      setSlotRead({ stamp, slots: next.filter((slot) => Date.parse(slot.at) > Date.now()), failed: false });
    }).catch((error) => {
      if (error instanceof RetiredTabRead || !valid()) return;
      setSlotRead({ stamp, slots: null, failed: true });
      notify({ type: 'error', title: t('loadFailed'), id: 'queue-slots-load' });
    });
    return () => { current = false; };
  }, [active, range, refresh, scheduleReady, seedText, getter, dataVersion, client, projectId, t, memory, slotsGeneration]);
  useEffect(() => {
    if (!active || mode === 'list' || isPhone || tab !== 'scheduled') return;
    let current = true;
    const stamp: ProjectionStamp = { getter, version: getter(), range, refresh, client, projectId };
    const valid = () => alive.current && current && committed.current.getter === getter && getter() === stamp.version
      && committed.current.range === range && committed.current.refresh === refresh
      && committed.current.client === client && committed.current.projectId === projectId;
    const read = () => client.readCalendar({ projectId, ...range });
    void (memory ? memory.read('queue-calendar', [projectId, range.fromUtc, range.toUtc, stamp.version], SHORT_MEMORY_MS, read, {
      settled: (result) => result.kind === 'ok',
    }) : read()).then((result) => {
      if (!valid()) return;
      setCalendarRead({ stamp, plans: result.kind === 'ok' ? result.value.items : [], failed: result.kind !== 'ok' });
      if (result.kind !== 'ok') {
        const disabled = result.kind === 'error' && result.error.code === 'X_SEND_DISABLED';
        notify({ type: 'error', title: disabled ? composerToast('xSendDisabled') : t('loadFailed'), id: 'queue-calendar-load' });
      }
    }).catch((error) => {
      if (error instanceof RetiredTabRead || !valid()) return;
      setCalendarRead({ stamp, plans: [], failed: true });
      notify({ type: 'error', title: t('loadFailed'), id: 'queue-calendar-load' });
    });
    return () => { current = false; };
  }, [active, client, projectId, range, mode, tab, isPhone, refresh, getter, dataVersion, t, composerToast, memory]);

  const page = pages[tab];
   
  const [shownTab, setShownTab] = useState<ComposerTab>(tab);
  if (!page.loading && shownTab !== tab) setShownTab(tab);
  const viewTab = page.loading ? shownTab : tab;
  const shownPage = pages[viewTab];
  // CHANGE 79: "All" selects only what is on screen: the calendar range in calendar view, the list otherwise.
  const calendarView = tab === 'scheduled' && mode !== 'list' && !isPhone;
  const visibleEntries = calendarView ? page.entries.filter((entry) => plans.some((plan) => plan.postId === entry.id)) : page.entries;
  const selection = useEntrySelection({
    entries: page.entries, visible: visibleEntries, scope: tab,
    deleteEntry: entry => composer!.deleteEntry(entry),
  });
  const { selecting, selected, toggle, cancel: cancelSelect } = selection;
  useEffect(() => {
    if (!page.complete || page.loading || page.failed || selection.busy) return;
    if ([...selected].some(id => !page.entries.some(entry => entry.id === id))) cancelSelect();
  }, [page, selected, selection.busy, cancelSelect]);
  const cardActions = composer ? {
    displayTimeZone: zone,
    openEntry: composer.openEntry,
    reuseEntry: composer.reuseEntry,
    deleteEntries: composer.deleteEntries,
    retryPublish: composer.retryPublish,
    unschedule: composer.unschedule,
  } : null;
   
  // schedule. A refresh's partial walk, or a slot read still in flight after a save, keeps the last settled list on screen, but
  // only within its scope: the same composer data version, composer and project. An acknowledged change (a post mutation) ends the
  // retention, so the list draws the skeleton until its own walk and slot read answer; a retained membership is never stale.
  const scheduledSettled = pages.scheduled.complete && slotsSettled;
  const [settledScheduled, setSettledScheduled] = useState<{ entries: typeof pages.scheduled.entries; slots: SlotRows | null; getter: () => number; version: number; projectId: string } | null>(null);
  const retained = settledScheduled !== null && settledScheduled.getter === getter && settledScheduled.version === currentVersion && settledScheduled.projectId === projectId ? settledScheduled : null;
  if (scheduledSettled && (retained?.entries !== pages.scheduled.entries || retained?.slots !== slots)) setSettledScheduled({ entries: pages.scheduled.entries, slots, getter, version: currentVersion, projectId });
  const scheduledContent = scheduledSettled ? { entries: pages.scheduled.entries, slots } : pages.scheduled.failed ? { entries: pages.scheduled.entries, slots: null } : retained;
  const grouped = useMemo(() => groupQueueSlots({ entries: scheduledContent?.entries ?? [], zone,
    slots: (scheduledContent?.slots ?? []).map((slot) => slot.at) }), [scheduledContent?.entries, scheduledContent?.slots, zone]);
  const calendarPlans = plans.filter((plan) => pages.scheduled.entries.some((entry) => entry.id === plan.postId)).map((plan) => ({ ...plan, displayTimezone: zone }));
  const gridLabels = useQueueGridLabels();
  const { today, tomorrow } = queueDayKeys(new Date(), zone);
  const dayHeading = (key: string) => ({
    label: key === today ? t('today') : key === tomorrow ? t('tomorrow') : new Intl.DateTimeFormat(locale, { weekday: 'long', timeZone: 'UTC' }).format(new Date(`${key}T00:00:00Z`)),
    date: formatInTimeZone(new Date(`${key}T12:00:00Z`), 'UTC', 'MMM-dd'),
  });
  // The skeleton's rows: every booked instant (the first-paint bookings, kept until every page answers, then the loaded posts) and
  // every future slot of the schedule over the list range, grouped by local day as the loaded list groups them.
  const bookedAt = useMemo(() => {
    const loaded = pages.scheduled.entries.flatMap((entry) => (entry.scheduledAt ? [new Date(entry.scheduledAt).toISOString()] : []));
    return pages.scheduled.complete ? loaded : [...new Set([...(initialLayout?.bookedAt ?? []), ...loaded])];
  }, [pages.scheduled, initialLayout]);
  const scheduledPhotos = useComposerPreviews(composerPhotoAssetIds(pages.scheduled.entries));
  const shownPhotos = useComposerPreviews(composerPhotoAssetIds(shownPage.entries));
  const list = <div className={styles.list} data-queue-list>{grouped.map(([key, items], index) => <section key={key} className={styles.day} data-queue-day={key}>
    <div className={styles.dayHead}><h2>{dayHeading(key).label}
      <small>{dayHeading(key).date}</small>
      {index === 0 ? <QueueTimezonePicker value={zone} presentation="inline" disabled={saving || !writer} onChange={(timeZone) => writer?.edit({ ...writer.value, timeZone })} /> : null}</h2>
    </div>
    {items.map((item) => item.entry ? <div key={item.entry.id} className={styles.slot} data-queue-instant={item.at}>
      {cardActions ? <ComposerEngageCard composer={cardActions} entry={item.entry} tab={tab} identity={identity} selecting={selecting} selected={selected.has(item.entry.id)} onToggleSelected={() => toggle(item.entry!.id)} timeLabel={planTimeLabel(item.at, zone)} previews={scheduledPhotos.previews} previewsPending={scheduledPhotos.pendingIds} /> : null}
    </div> : <div key={item.at} inert={selecting}><QueueEmptySlot at={item.at} zone={zone} composer={composer} className={styles.emptySlot} timeClassName={styles.slotTime} data-queue-instant={item.at} /></div>)}
  </section>)}</div>;

  const calendarMode = queueCalendarMode({ tab: viewTab, schedule, mode, isPhone });
  const calendarFrame = calendarMode !== null;
  // The Scheduled list waits for the schedule, every posts page and the slot read, then renders them in one step. It keeps its
  // settled content only within that content's data scope (above); any other unsettled state, including a refresh after an
  // acknowledged post change, draws the skeleton until the walk and the slot read answer again.
  const scheduledSettling = viewTab === 'scheduled' && schedule !== null && scheduledContent === null;
  // Full booked membership: a first-paint layout carries it. A read-failure layout does not, so its first skeleton waits for every
  // Scheduled posts page (the approved Spinner until then) and never shows a schedule-only shape that later gains booked rows.
  // Once the list has revealed, membership is known and a refresh keeps the skeleton shape it already had.
  const membershipKnown = initialLayout !== null || revealed || pages.scheduled.complete;
  const loadingShape = useMemo(() => queueLoadingShape({ schedule, range, bookedAt, membershipKnown, now: new Date().getTime() }), [schedule, range, bookedAt, membershipKnown]);
  const loadingBody = (shownPage.loading || !schedule && !scheduleFailed || scheduledSettling) && !calendarFrame;
  const scheduledListShown = viewTab === 'scheduled' && !calendarFrame && !shownPage.loading && schedule !== null && !scheduledSettling;
  // The owner's lane: a saved schedule is written only as it is, and an unsaved seed is first saved only after the list (or the
  // calendar) has loaded, never during loading. Each run reads or saves in the display zone the seed was drawn in.
  const laneOpenable = savedSchedule !== null || revealed || (calendarFrame && !calendarLoading);
  useEffect(() => {
    if (!laneOpenable) return;
    if (!active) return;
    const previous = writerRef.current;
    if (previous && (pendingSave.current || !savedSchedule || (previous.saved?.revision ?? 0) >= savedSchedule.revision)) return;
    let current = true;
    let lane: ScheduleWriter | undefined;
    (savedSchedule ? Promise.resolve(savedSchedule) : queueClient.ensure(timeZone, memory, () => current && memory?.active !== false)).then((saved) => {
      if (!current) return;
      lane = new ScheduleWriter(saved, timeZone, {
        read: queueClient.read,
        async put(value, expectedRevision) {
          memory?.invalidate('queue-layout', 'queue-slots', 'queue-calendar', 'queue-lists');
          const result = await queueClient.put(value, expectedRevision);
          memory?.invalidate('queue-layout', 'queue-slots', 'queue-calendar', 'queue-lists');
          return result;
        },
        changed(next, pending) { if (alive.current) { pendingSave.current = pending; setValue(next); setSaving(pending); } },
        acknowledged() { if (alive.current) setRefresh((value) => value + 1); },
        moved() { if (alive.current) void loadList('scheduled'); },
        failed(error) { notify({ type: 'error', title: t('saveFailed'), description: t(scheduleFailureKey(error)) }); },
      });
      previous?.dispose();
      writerRef.current = lane;
      setWriter(lane);
      setValue(lane.value);
      setScheduleFailed(false);
    }).catch(() => {
      if (current) { setScheduleFailed(true); notify({ type: 'error', title: t('loadFailed'), id: 'queue-schedule-load' }); }
    });
    return () => { current = false; };
  }, [active, laneOpenable, savedSchedule, timeZone, loadList, t, scheduleReadAttempt, memory]);
  // The first reveal latches while rendering (the adjust-state-during-render pattern): a later refresh never re-gates the list.
  if (scheduledListShown && !revealed) setRevealed(true);
  return <section className={styles.section} data-queue-section data-workspace-destination="calendar">
    <DashPageSlot name="toolbarEnd">
      {tab === 'scheduled' && !selection.selecting ? <DashPageAction><EditQueueButton label={t('editQueue')} disabled={!value || !writer || scheduleFailed} onClick={() => setEditOpen(true)} /></DashPageAction> : null}
      <DashPageAction align={selection.selecting ? 'start' : 'end'}>
      <div className={styles.toolbarGroup}>
      <EntrySelectionToolbar selection={{ ...selection,
        toggleAll() { if (page.complete && !page.failed && getter() === currentVersion) selection.toggleAll(); },
        async remove() { if (page.complete && !page.failed && getter() === currentVersion) await selection.remove(); },
      }} className={styles.selection} countClassName={styles.count} disabled={!composer || page.entries.length + shownPage.entries.length === 0} labels={{
        select: t('select'), selected: t('selected', { count: selected.size }), all: t('all'), none: t('none'),
        cancel: t('cancel'), delete: t('delete'), confirm: t('confirm'), deleteAria: t(selection.confirming ? 'confirm' : 'delete'),
      }}>
        {tab === 'scheduled' && composer && writer ? <BulkReschedule composer={composer} chosen={selection.chosen} onTimeZoneChange={(timeZone) => writer.edit({ ...writer.value, timeZone })} onDone={cancelSelect} /> : null}
      </EntrySelectionToolbar>
      {tab === 'scheduled' && !selection.selecting && !isPhone ? <SegmentedToggle ariaLabel={t('calendar')} size="M" value={mode === 'list' ? 'list' : 'calendar'}
          options={[{ value: 'list', label: <List size={16} aria-hidden />, ariaLabel: t('list') }, { value: 'calendar', label: <Appointment01Icon size={16} />, ariaLabel: t('calendar') }]}
          onChange={(next) => onSelectMode(next === 'list' ? 'list' : mode === 'list' ? 'month' : mode)} /> : null}
      </div>
      </DashPageAction>
    </DashPageSlot>
    <DashPageSlot name="toolbar">
    <ColumnTabs ariaLabel={t('title')} value={tab} tabs={tabs.map((name) => ({ id: name, label: t(name), count: counts ? counts[name] : null }))}
      onChange={(name) => { if (selection.busy) return; onSelectStatus(name); cancelSelect(); }} />
    </DashPageSlot>
    <div className={styles.body} role="tabpanel">
      {loadingBody ? <QueueLoadingRegion tab={viewTab} counts={counts} shape={loadingShape} /> : null}
      {page.failed || scheduleFailed || slotsFailed || calendarFailed && mode !== 'list' ? <Button type="button" variant="secondary" size="S" onClick={() => { if (scheduleFailed) setScheduleReadAttempt((attempt) => attempt + 1); reload(); }}>{t('retry')}</Button> : null}
      {calendarMode !== null ? <QueueCalendarFrame mode={calendarMode} selectedDay={day} todayDay={today} plans={calendarPlans} labels={gridLabels} locale={locale} loading={calendarLoading || shownPage.loading} onSelectDay={onSelectDay} onSelectMode={onSelectMode} selecting={selecting} selectedPostIds={selected} onOpenPlan={(plan) => {
          if (selecting) toggle(plan.postId); else { onSelectDay(planDayKey(plan.instantUtc, zone)); const entry = page.entries.find((entry) => entry.id === plan.postId); if (entry) void composer?.openEntry(entry); }
        }} renderEmptySlots={mode === 'week' ? (key) => (slots ?? []).filter((slot) => planDayKey(slot.at, zone) === key && !page.entries.some((entry) => entry.scheduledAt === slot.at)).map((slot) => <span key={slot.at} className={styles.calendarSlot} data-queue-instant={slot.at}>{planTimeLabel(slot.at, zone)}</span>) : undefined} /> : null}
      {!shownPage.loading && schedule && !scheduledSettling && (viewTab === 'scheduled' ? <>
        {mode !== 'list' && !isPhone ? null : list}
        {shownPage.complete && grouped.length === 0 && slots !== null ? <EmptyState title={t('empty', { tab: t(viewTab).toLowerCase() })} /> : null}
      </> : shownPage.entries.length ? <Masonry className={styles.cards}>{shownPage.entries.map((entry) => cardActions ? <div key={entry.id}><ComposerEngageCard composer={cardActions} entry={entry} tab={viewTab} identity={identity} selecting={selecting} selected={selected.has(entry.id)} onToggleSelected={() => toggle(entry.id)} previews={shownPhotos.previews} previewsPending={shownPhotos.pendingIds} /></div> : null)}</Masonry> : !shownPage.failed ? <EmptyState title={t('empty', { tab: t(viewTab).toLowerCase() })} /> : null)}
      {!shownPage.complete && !shownPage.loading && !shownPage.failed && !scheduledSettling ? <QueueRowLoading scheduled={viewTab === 'scheduled'} /> : null}
    </div>
    {editOpen && writer && value ? <QueueEdit writer={writer} value={value} saving={saving} onClose={() => setEditOpen(false)} /> : null}
  </section>;
}
