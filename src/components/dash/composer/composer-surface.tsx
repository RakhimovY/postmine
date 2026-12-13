'use client';

import { ChevronRight } from 'lucide-react';
import { TypewriterGlyph as SquarePen } from '@/components/ui/composer-icons';
import { PanelToggleIcon } from '@/components/ui/panel-toggle-icon';
import { useIsPhone } from '@/components/ui/modal';
import { useLocale, useTranslations } from 'next-intl';
import { ComposerContext } from './composer-context';
import { useContext, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { Hint } from '@/components/ui/tooltip';
import { Skeleton } from '@/components/ui/skeleton';
import { ColumnTabs } from '@/components/ui/column-tabs';
import { ChatHeaderSlot } from '../chat/chat-header-slot';
import { ChatIcon } from '../chat/chat-icon';
import { SegmentedToggle } from '@/components/ui/segmented-toggle';
import { useOptionalDashNavigation } from '../dash-app-shell';
import { useOpenProductsContext } from '@/components/context/products/open-products-context';
import { useDisplayTimeZone } from '../posts-workspace/calendar/use-display-timezone';
import { X_POST_LIMIT, formatComposerScheduledAt } from './composer-model';
import { createAiDetector } from './ai-detection-client';
import { createComposerClient, type ComposerClient, type ComposerListTab } from './composer-client';
import { ComposerEditor } from './composer-editor';
import { ComposerList } from './composer-lists';
import { EditQueueButton } from '../queue/edit-queue-button';
import { Button, ButtonSplit } from '@/components/ui/button';
import { ComposerListSlotContext, type ComposerListSlot } from './composer-list-slot';
import type { ComposerIdentity } from './composer-part';
import type { DictationCaptureStarter } from './dictation/capture';
import { PublishDialog, type PublishReview } from './publish-dialog';
import { ScheduleDialog } from './schedule-dialog';
import { useComposer, type AiDetector, type ComposerController, type ComposerTab } from './use-composer';
import { ReviewSection } from '../post-studio/review-section';
import { authorOf } from '../post-studio/generated-post-card';
import styles from './composer.module.css';

 
const productDetector: AiDetector = createAiDetector();

export type ComposerHostNavigation = (destination: 'queue' | 'plans' | 'postStudio') => void;

export function useComposerSurface(): ComposerController | null {
  return useContext(ComposerContext)?.composer ?? null;
}

/** The account identity the shell shows in the sidebar (name, `@handle`, avatar); null outside the dashboard shell. */
export function useComposerIdentity(): ComposerIdentity | null {
  return useContext(ComposerContext)?.identity ?? null;
}

 
export function ComposerProvider({ identity, client, detector = productDetector, charLimit = X_POST_LIMIT, onHostNavigate, onOpenContext, onOpenComposer, dictation, children }: {
  identity: ComposerIdentity;
  client?: ComposerClient;
  detector?: AiDetector;
  charLimit?: number;
  onHostNavigate?: ComposerHostNavigation;
  /** The Context opener of a host without the dashboard (the extension panel); the dashboard uses its own. */
  onOpenContext?: () => void;
  /** Runs before every composer open (openComposer) of a host whose page is not the Composer: the extension panel switches to its Composer tab. */
  onOpenComposer?: () => void;
  /** The dictation provider of a host without the website's (the extension panel's injected capture). */
  dictation?: DictationCaptureStarter;
  children: ReactNode;
}) {
  const resolvedClient = useMemo(() => client ?? createComposerClient(), [client]);
  const browserTimeZone = useDisplayTimeZone();
  const [timeZoneOverride, setTimeZone] = useState<string | null>(null);
  const displayTimeZone = timeZoneOverride ?? browserTimeZone;
  const composer = useComposer({ client: resolvedClient, detector, displayTimeZone, charLimit });
  // Post Studio's Draft, Schedule and Use each open the composer first, so one wrapper sees all of them.
  const hosted = useMemo<ComposerController>(() => onOpenComposer ? { ...composer, openComposer: (input) => { onOpenComposer(); return composer.openComposer(input); } } : composer, [composer, onOpenComposer]);
  const value = useMemo(() => ({ composer: hosted, identity, setTimeZone, onHostNavigate, onOpenContext, dictation }), [hosted, identity, onHostNavigate, onOpenContext, dictation]);
  return <ComposerContext.Provider value={value}>{children}</ComposerContext.Provider>;
}

/** Autosave is silent while it works and when it succeeds; only a failed save shows, inline, with its retry. */
export function SaveError({ composer }: { composer: ComposerController }) {
  const t = useTranslations('dashboard.composer.save');
  if (composer.saveState !== 'error') return null;
  return (
    <span className={styles.saveError} role="alert" data-composer-save="error">
      {t('notSaved')} · <Button variant="inline" onClick={composer.retrySave}>{t('retry')}</Button>
    </span>
  );
}

function IconAction({ label, onClick, disabled, active, children, data, className }: {
  label: string;
  onClick: () => void;
  disabled?: boolean;
  active?: boolean;
  children: ReactNode;
  data?: string;
  className: string;
}) {
  return (
    <Hint label={label}>
      <button type="button" className={className} aria-label={label} aria-disabled={disabled || undefined} data-active={active || undefined}
        data-composer-action={data} onClick={() => { if (!disabled) onClick(); }}>
        {children}
      </button>
    </Hint>
  );
}

/** The header's right-hand actions: New post, the Schedule split button and Publish (flat in the header row). */
function SubmitActions({ composer, mobile, preparing, onArrow, onPublish }: { composer: ComposerController; mobile: boolean; preparing: boolean; onArrow: () => void; onPublish: () => void }) {
  const t = useTranslations('dashboard.composer');
  const disabled = !composer.canSubmit || composer.busy !== null;
  const editingScheduled = composer.draft.status === 'scheduled';
  return (
    <>
      <Hint label={t('header.newDraftHint')}>
        <Button variant="accent3" size="S" data-composer-action="new-draft"
          disabled={composer.busy !== null || !composer.draft.parts.some((part) => part.text.trim() !== '')}
          loading={composer.busy === 'newDraft'} onClick={() => void composer.newDraft()} aria-label={t('header.newDraft')}>
          {/* A 400px drawer with the Compose | Chat switch drops the label for the icon (composer.module.css); the name stays on the button. */}
          <span className={styles.draftIcon} aria-hidden="true"><SquarePen size={14} /></span>
          <span className={styles.draftLabel}>{mobile ? t('header.newShort') : t('header.newDraft')}</span>
        </Button>
      </Hint>
      {editingScheduled ? (
        <ButtonSplit disabled={disabled} main={{ 'data-composer-action': 'update', loading: composer.busy === 'update', onClick: () => void composer.updateScheduled(), children: <span>{t('header.update')}</span> }} />
      ) : (
        <ButtonSplit
          size="L"
          className={styles.scheduleSplit}
          disabled={disabled}
          main={{ 'data-composer-action': 'schedule', loading: composer.busy === 'schedule', hint: t('header.scheduleHint'), onClick: () => void composer.scheduleNext(), children: <span>{t('header.schedule')}</span> }}
          arrow={{ 'data-composer-action': 'schedule-at', 'aria-label': t('header.pickTime'), hint: t('header.pickTime'), onClick: onArrow, children: <ChevronRight size={14} aria-hidden="true" /> }}
        />
      )}
      <Hint label={t('header.publishHint')}>
        <Button variant="primary" size="S" data-composer-action="publish" disabled={disabled || preparing} loading={preparing}
          aria-busy={composer.busy === 'publish' || undefined} onClick={onPublish}>
          <span>{t('header.publish')}</span>
        </Button>
      </Hint>
    </>
  );
}

/** `dashboard` (default) is the shell's drawer with its action header; `sidebar` is the extension frame: the same Composer and header at desktop width, without the close-panel button. */
/** The column width under which the composer uses its narrow layout (the 400px drawer). Matches the CSS container query in composer.module.css. */
const NARROW_COLUMN_PX = 444;

export type ComposerPresentation = 'dashboard' | 'sidebar';



 
export type ComposerChatView = { active: boolean; label: string; content: ReactNode; onChange: (active: boolean) => void; onClose: () => void };

export function ComposerColumn({ presentation = 'dashboard', phoneToolbar = false, chat }: { presentation?: ComposerPresentation; phoneToolbar?: boolean; chat?: ComposerChatView } = {}) {
  const context = useContext(ComposerContext);
  const t = useTranslations('dashboard.composer');
  const locale = useLocale();
  const navigation = useOptionalDashNavigation();
  const openDashboardContext = useOpenProductsContext();
  const mobile = useIsPhone();
  const sidebar = presentation === 'sidebar';
  // The sidebar renders the desktop Composer at any width (founder pos1840-sidebar-composer); the dashboard and real phones keep the viewport switch.
  const phoneLayout = mobile && !sidebar;
  const [foldVisible, setFoldVisible] = useState(true);
  const [scheduleOpen, setScheduleOpen] = useState(false);
  const [review, setReview] = useState<PublishReview | null>(null);
  const [preparing, setPreparing] = useState(false);
  const publishRun = useRef(0);
  // CHANGE 90: the header hosts the active list's shared selection toolbar; the list reports when it is selecting.
  const [listSlotElement, setListSlotElement] = useState<HTMLElement | null>(null);
  const [listSelecting, setListSelecting] = useState(false);
  const [chatHeader, setChatHeader] = useState<HTMLDivElement | null>(null);
  // A column narrower than NARROW_COLUMN_PX (the 400px drawer) folds the toolbar into More and drops the tab counts, as the phone layout does.
  const [columnNode, setColumnNode] = useState<HTMLElement | null>(null);
  const [narrow, setNarrow] = useState(false);
  useLayoutEffect(() => {
    if (!columnNode || typeof ResizeObserver === 'undefined') return;
    const measure = () => setNarrow(columnNode.getBoundingClientRect().width < NARROW_COLUMN_PX);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(columnNode);
    return () => observer.disconnect();
  }, [columnNode]);
  const listSlot = useMemo<ComposerListSlot>(() => ({ element: listSlotElement, setSelecting: setListSelecting }), [listSlotElement]);
  if (!context) return null;
  const { composer, identity, setTimeZone } = context;
  const listTab = composer.tab === 'compose' ? null : composer.tab;
  const counts = composer.counts;
   
  // loading chip until the lists report them.
  const columnTabs = (['compose', 'drafts', 'scheduled', 'sent'] as const).map((tab) => ({
    id: tab,
    label: tab === 'compose' || !phoneLayout ? t(`tabs.${tab}`) : t(`tabs.mobile.${tab}`),
    count: tab === 'compose' || phoneLayout || sidebar || narrow ? undefined : counts ? counts[tab as ComposerListTab] : null,
  }));

  // The dialog opens at once; the preflight (save, then preview) runs while it shows its loading state.
  const openPublish = async () => {
    const run = ++publishRun.current;
    setPreparing(true);
    const parts = composer.draft.parts;
    const prepared = await composer.preparePublish();
    if (run !== publishRun.current) return;
    setPreparing(false);
    if (prepared) setReview({ ...prepared, parts });
  };
  const cancelPublish = () => {
    publishRun.current += 1;
    setPreparing(false);
    setReview(null);
  };

  // Ctrl/⌘+Z, Ctrl/⌘+⇧+Z and Ctrl/⌘+Y work anywhere in the composer. A text field keeps its own undo, and the
  // part editor has already handled the key (its handler prevents default), so only the rest reaches this.
  const onShortcut = (event: KeyboardEvent<HTMLElement>) => {
    if (event.defaultPrevented || composer.readOnly || !(event.metaKey || event.ctrlKey)) return;
    const target = event.target as HTMLElement;
    if (target.closest('input, textarea, [contenteditable="true"], [role="dialog"]')) return;
    const key = event.key.toLowerCase();
    if (key === 'z' && !event.shiftKey) { event.preventDefault(); composer.undo(); }
    else if ((key === 'z' && event.shiftKey) || key === 'y') { event.preventDefault(); composer.redo(); }
  };

  const tabs = <ColumnTabs<ComposerTab> tabs={columnTabs} value={composer.tab} onChange={composer.setTab} ariaLabel={t('tabs.label')} className={styles.tabsColumn} scroll={narrow && !phoneLayout && !sidebar} />;

  // Desktop: [close] [tabs] … [New post] [Schedule ›] [Publish] on one row. Phone: the tabs get their own row.
  const header = (
    <>
      <header className={styles.header} data-composer-header>
        <div className={styles.headerRow} data-composer-header-row>
          {sidebar && !chat?.active ? null : (
            <IconAction label={t('header.close')} onClick={chat?.active ? chat.onClose : () => composer.setOpen(false)} data="close" className={styles.closeButton}>
              <PanelToggleIcon side="right" size={20} />
            </IconAction>
          )}
          {chat ? <SegmentedToggle ariaLabel={t('label')} size="S" variant="accent"
            value={chat.active ? 'chat' : 'compose'} onChange={(view) => chat.onChange(view === 'chat')}
            options={[
              { value: 'compose', ariaLabel: t('tabs.compose'), label: <SquarePen size={14} aria-hidden="true" /> },
              { value: 'chat', ariaLabel: chat.label, label: <ChatIcon size={14} /> },
            ]} /> : null}
          <span className={styles.headerSpacer} />
          {chat?.active ? <div ref={setChatHeader} className={styles.chatActions} /> : listTab ? (
            <>
              {listTab === 'scheduled' && !listSelecting ? (
                <EditQueueButton label={t('header.editQueue')} data-composer-action="edit-queue" onClick={() => {
                  if (context?.onHostNavigate) context.onHostNavigate('queue');
                  else {
                    navigation?.selectNavItem('queue');
                    if (mobile) composer.setOpen(false);
                  }
                }} />
              ) : null}
              <div className={styles.headerListSlot} ref={setListSlotElement} data-composer-list-slot />
            </>
          ) : (
            <SubmitActions composer={composer} mobile={phoneLayout || phoneToolbar} preparing={preparing} onArrow={() => setScheduleOpen(true)} onPublish={() => void openPublish()} />
          )}
        </div>
      </header>
      <div className={styles.headerDivider} data-composer-divider />
    </>
  );

  const footer = listTab ? null : (
    <div className={styles.footer}>
      <div className={styles.footerInner} data-composer-footer>
        <SaveError composer={composer} />
        {composer.nextSlot ? (
          <Button variant="row" onClick={() => setScheduleOpen(true)} disabled={!composer.canSubmit}>
            {composer.draft.status === 'scheduled' && composer.draft.scheduledAt
              ? t('footer.scheduledAt', { label: formatComposerScheduledAt(composer.draft.scheduledAt, composer.displayTimeZone, locale, 'slot') })
              : t('footer.scheduleAt', { label: composer.nextSlot.label })}
          </Button>
        ) : composer.nextSlotFailed ? <span className={styles.footerNote}>{t('footer.noSlot')}</span> : <Skeleton width={220} height={16} className={styles.footerSkeleton} />}
      </div>
    </div>
  );

  const editor = (
    <ComposerEditor composer={composer} identity={identity} foldVisible={foldVisible} onToggleFold={() => setFoldVisible((value) => !value)} desktopLayout={sidebar} phoneToolbar={phoneToolbar || narrow}
      onOpenContext={context?.onOpenContext ?? openDashboardContext} dictation={context?.dictation} />
  );

  const dialogs = (
    <>
      <ScheduleDialog
        open={scheduleOpen}
        title={t('schedule.title')}
        timeZone={composer.displayTimeZone}
        onTimeZoneChange={setTimeZone}
        nextSlotLabel={composer.nextSlot?.label ?? null}
        queue={composer}
        onClose={() => setScheduleOpen(false)}
        onSubmit={composer.schedule}
      />
      <PublishDialog
        review={review}
        author={authorOf(identity)}
        onPublish={composer.publish}
        loading={preparing}
        onClose={cancelPublish}
        onDone={() => { setReview(null); composer.finishPublished(); }}
      />
    </>
  );

  const open = composer.open || Boolean(chat?.active);
  return (
    <ComposerListSlotContext.Provider value={listSlot}>
    <>
      <aside ref={setColumnNode} className={styles.column} data-open={open} data-composer-mode={phoneLayout ? 'mobile' : 'drawer'} data-composer-presentation={sidebar ? 'sidebar' : undefined} aria-label={t('label')} aria-hidden={!open || undefined} inert={!open}
        onKeyDown={onShortcut}>
        <div className={styles.panel} data-composer-panel>
          {header}
          {chat?.active ? null : <div className={styles.tabs} data-composer-tabs>{tabs}</div>}
          <div className={styles.body} role="tabpanel" data-composer-body={chat?.active ? 'chat' : listTab ?? 'compose'}>
            {chat ? <div className={styles.chatContent} hidden={!chat.active}><ChatHeaderSlot.Provider value={chatHeader}>{chat.content}</ChatHeaderSlot.Provider></div> : null}
            {chat?.active ? null : listTab ? <ComposerList composer={composer} tab={listTab} identity={identity} onTimeZoneChange={setTimeZone} /> : (
              <>
                {editor}
                <div className={styles.reviewBlock}>
                  <ReviewSection author={authorOf(identity)} composer={composer} hideWhenEmpty inComposer onCreateMore={() => {
                    if (context?.onHostNavigate) context.onHostNavigate('postStudio');
                    else {
                      navigation?.selectNavItem('postStudio');
                      if (mobile) composer.setOpen(false);
                    }
                  }} />
                </div>
              </>
            )}
          </div>
          {chat?.active ? null : footer}
        </div>
        {dialogs}
      </aside>
      {!open && !mobile && composer.everOpened ? (
        <Hint label={t('reopen')} side="left">
          <Button variant="fab" className={styles.reopen} aria-label={t('reopen')} onClick={() => composer.setOpen(true)} data-composer-action="reopen">
            <SquarePen size={22} aria-hidden="true" />
          </Button>
        </Hint>
      ) : null}
    </>
    </ComposerListSlotContext.Provider>
  );
}
