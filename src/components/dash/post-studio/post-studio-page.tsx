'use client';

import { isSelfHostOriginPair } from '@/lib/csp';
import { useEffect, useRef, useState, type KeyboardEvent } from 'react';
import { useTranslations } from 'next-intl';
import { Info, Pause, Pencil, PenLine, Play, ShieldCheck, Target, Trash2 } from 'lucide-react';
import { Modal } from '@/components/ui/modal';
import { Button, ButtonSplit } from '@/components/ui/button';
import { QuillWrite01Icon } from '@/components/ui/quill-write-01-icon';
import { MagicWand01Icon } from '@/components/ui/magic-wand-01-icon';
import { DashPageSlot } from '../dash-app-shell';
import { HowCard, HowCollapse, useHowState } from '../feeds/feeds-how';
import feedsStyles from '../feeds/feeds.module.css';
import consentBody from '../engage/engage-consent-body.module.css';
import consentModal from '../engage/engage-consent-modal.module.css';
import { fetchContextCreators, fetchKeywords, loadWriters, removeWriter, saveWriter, toInput, useWriterStore, WriterRequestError, type Writer } from './writers-store';
import { AboutLead, DEFAULTS, OptionTile, WriterFormModal, useMainProduct, writerIconFor, type WriterAuthor, type WriterSettings } from './post-studio-form-modal';
import { GeneratedHistory } from './generated-history';
import { ReviewSection } from './review-section';
import { useComposerIdentity, useComposerSurface } from '../composer/composer-surface';
import { GeneratedPostCard, authorOf } from './generated-post-card';
import { PostCardHeader } from '../engage/engage-post-card';
import { RunHistory } from './run-history';
import { AuthorWarningBadge } from './author-warning';
import { StatusPill } from './status-pill';
import styles from './post-studio.module.css';
import { MotionItem, usePresentItems } from '@/components/ui/use-presence';
import { useArmConfirm } from '@/components/ui/use-arm-confirm';
import { Skeleton } from '@/components/ui/skeleton';
import { useInfiniteSentinel } from '../use-infinite-sentinel';
import { notify } from '@/lib/toast';
import { track } from '@/lib/analytics';
import { UiGlyph, WriterIcon } from '@/components/ui/writer-icons';
import { useBusyPress } from '@/components/ui/use-busy-press';
import { refreshLoadedLists } from './studio-lists';
import { fetchRun, RunRequestError, runStatus, startRun } from './runs-client';

 
const WRITER_PAGE = 10;
 
const RUN_POLL_MS = 3000;
 
const POLL_RETRIES = 3;
/** The create step the "What is Post Studio?" explainer opens once acknowledged. */
type Next = 'picker' | 'create';

 
const HOW_DISMISSED_KEY = 'pm.post-studio.how-dismissed';
const EXPLAINED_KEY = 'pm.post-studio.explained';

function readExplained(): boolean {
  try {
    return window.localStorage.getItem(EXPLAINED_KEY) === '1';
  } catch {
    return false;
  }
}

function writeExplained(): void {
  try {
    window.localStorage.setItem(EXPLAINED_KEY, '1');
  } catch {
    // Storage can be unavailable; the explainer then shows again on the next visit.
  }
}

 
export function PostStudioPage() {
  const t = useTranslations('dashboard.postStudio');
  const tCreate = useTranslations('dashboard.postStudio.create');
  const tAi = useTranslations('dashboard.aiCredits');
  const composer = useComposerSurface();
  const author = authorOf(useComposerIdentity());
  const writerStore = useWriterStore();
  const writers = writerStore.writers.filter((writer) => !writer.deleted);
  const zone = writerStore.zone ?? 'UTC';
  const [pages, setPages] = useState(1);
  const shown = Math.min(writers.length, pages * WRITER_PAGE);
  const presented = usePresentItems(writers.slice(0, shown), (writer) => writer.id);
  const writersSentinel = useInfiniteSentinel<HTMLDivElement>(writerStore.loaded && shown < writers.length, () => setPages((page) => page + 1), shown);
  const listState = !writerStore.loaded ? 'skeleton' : writerStore.failed ? 'error' : writers.length === 0 ? 'empty' : 'shown';
  useEffect(() => { track('post_studio_writers_state', { state: listState }); }, [listState]);
  useEffect(() => { loadWriters().catch(() => notify({ type: 'error', title: t('list.loadFailed') })); }, [t]);
  const [runningIds, setRunningIds] = useState<readonly string[]>([]);
  const [howOpen, setHow] = useHowState(HOW_DISMISSED_KEY);
  const [explained, setExplained] = useState(readExplained);
  const [explainerNext, setExplainerNext] = useState<Next | null>(null);
  const [picker, setPicker] = useState(false);
  const [form, setForm] = useState<{ editing: Writer | null; prefill?: Partial<WriterSettings>; focusKeywords?: boolean } | null>(null);

  // The create form opens at once; the Context creators fill its Authors picker when their read returns (no wait, no spinner).
  const [contextAuthors, setContextAuthors] = useState<WriterAuthor[] | null>(null);
  // A new writer's form, prefilled when a preset asks for it; the Context creators fill its Authors picker when their read returns.
  const openCreate = (prefill?: Partial<WriterSettings>) => {
    setContextAuthors(null);
    setForm({ editing: null, prefill });
    fetchContextCreators().then(setContextAuthors, () => notify({ type: 'error', title: tCreate('authorsFailed') }));
  };
  const openNext = (next: Next) => {
    if (next === 'picker') {
      setPicker(true);
      return;
    }
    openCreate();
  };
  // The explainer is shown once: before the first create flow, then never again (acknowledgement in localStorage).
  const startNew = (next: Next) => {
    if (explained) openNext(next);
    else setExplainerNext(next);
  };
  const gotIt = () => {
    writeExplained();
    setExplained(true);
    const next = explainerNext;
    setExplainerNext(null);
    if (next) openNext(next);
  };
  const failed = (error: unknown) => notify({ type: 'error', title: error instanceof WriterRequestError && error.code === 'no_main_product' ? tCreate('noProduct')
    : error instanceof WriterRequestError && error.code === 'own_account' ? tCreate('ownAccount') : t('list.saveFailed') });
   
  // with none opens the form, keywords focused.
   
  const pick = async (preset: Partial<WriterSettings>) => {
    const base = { ...DEFAULTS, timezone: zone, ...preset };
    const settings: WriterSettings = { ...base, icon: writerIconFor(base.aboutKind, base.shape) };
     
    // opens prefilled and its picker stays empty (Create waits for an author).
    if (settings.aboutKind === 'authors') {
      const creators = await fetchContextCreators().catch(() => []);
      if (creators.length === 0) {
        setPicker(false);
        openCreate(settings);
        return;
      }
      settings.authors = creators;
    }
    try {
      if (settings.shape === 'popular') settings.keywords = (await fetchKeywords(settings.aboutKind === 'product' ? 'product' : 'profile')).join(', ');
      if (settings.shape === 'popular' && settings.keywords.trim() === '') {
        setPicker(false);
        setForm({ editing: null, prefill: settings, focusKeywords: true });
        return;
      }
      await saveWriter(null, toInput(settings, true));
      notify({ type: 'success', title: t('create.created') });
    } catch (error) {
      failed(error);
    }
    setPicker(false);
  };
  const save = (settings: WriterSettings) => {
    const editing = form?.editing ?? null;
    return saveWriter(editing?.id ?? null, toInput(settings, editing?.active ?? true)).then(() => setForm(null), failed);
  };
  const toggle = (writer: Writer, active: boolean) => saveWriter(writer.id, toInput(writer, active)).then(() => undefined, failed);
   
  const remove = (writer: Writer) => removeWriter(writer.id).then(
    () => notify({ type: 'success', title: t('list.deleted') }),
    () => notify({ type: 'error', title: t('list.deleteFailed') }),
  );
   
  // and Run history lists are read again at start and end, so the run's row and its posts appear from the server.
  const watchRun = (writer: Writer, runId: string) => {
    void refreshLoadedLists();
    // A failed read retries on the same cadence; only POLL_RETRIES in a row end the tracking (the run may still be going).
    const poll = (failures: number): Promise<void> => fetchRun(runId).then((run) => {
      if (run.status === 'running') {
        window.setTimeout(() => { void poll(0); }, RUN_POLL_MS);
        return;
      }
      setRunningIds((current) => current.filter((id) => id !== writer.id));
      void refreshLoadedLists();
      const counts = { posts: run.postsDone, target: run.postsTarget };
      if (run.status === 'failed' || run.errorCode === 'insufficient_credits') {
        const title = run.errorCode === 'insufficient_credits' ? tAi('insufficient.title') : t('run.failed');
        notify({ type: 'error', title, description: t('runs.partial', counts) });
      } else if (runStatus(run) !== 'done') {
        const key = run.errorCode === 'not_enough_author_posts' ? 'runs.notEnough' : 'runs.partial';
        notify({ type: 'warning', title: t(key, counts) });
      } else notify({ type: 'success', title: t('list.postsReady', { count: run.postsDone }) });
    }, () => {
      if (failures < POLL_RETRIES) {
        window.setTimeout(() => { void poll(failures + 1); }, RUN_POLL_MS);
        return;
      }
      setRunningIds((current) => current.filter((id) => id !== writer.id));
      notify({ type: 'error', title: t('run.failed') });
    });
    void poll(0);
  };
  // Resolves once the run has started (or failed to start): the Run now button is busy until then; the run's own tracking is not awaited.
  const run = (writer: Writer) => {
    if (runningIds.includes(writer.id)) return;
    setRunningIds((current) => [...current, writer.id]);
    return startRun(writer.id).then(
      (started) => watchRun(writer, started.id),
      (error: unknown) => {
        // A running run of this writer already exists: follow it instead of starting another.
        if (error instanceof RunRequestError && error.code === 'run_in_progress' && error.runId) {
          watchRun(writer, error.runId);
          return;
        }
        setRunningIds((current) => current.filter((id) => id !== writer.id));
        notify({ type: 'error', title: t('run.failed') });
      },
    );
  };
  const explainer = <ExplainerModal open={explainerNext !== null} onGotIt={gotIt} onClose={() => setExplainerNext(null)} />;
  const picked = picker ? <PresetPicker onClose={() => setPicker(false)} onPick={pick} /> : null;
  const modal = form ? <WriterFormModal initial={form.editing} prefill={form.prefill} contextAuthors={form.editing ? null : contextAuthors}
    focusKeywords={form.focusKeywords} zone={zone} onClose={() => setForm(null)} onSave={save} /> : null;

  return (
    <div className={styles.page} data-post-studio-page>
      <DashPageSlot name="info">
        <Button variant="icon" size="S" iconOnly aria-label={t('info')} aria-expanded={howOpen} onClick={() => setHow(!howOpen)}>
          <Info size={18} aria-hidden="true" />
        </Button>
      </DashPageSlot>
      <HowCollapse open={howOpen}>
        <HowCard
          id="post-studio-how-title"
          className={styles.howFirst}
          title={t('how.title')}
          dismissLabel={t('how.dismiss')}
          onDismiss={() => setHow(false)}
          rows={[
            { icon: <Target size={16} aria-hidden="true" />, text: t('how.pick') },
            { icon: <PenLine size={16} aria-hidden="true" />, text: t('how.write') },
            { icon: <ShieldCheck size={16} aria-hidden="true" />, text: t('how.review') },
          ]}
        />
      </HowCollapse>
      {writerStore.loaded ? null : (
        <section className={styles.block} data-post-studio-loading>
          <div className={styles.writerList}>
            {[0, 1].map((index) => <Skeleton key={`skeleton-${index}`} className={styles.rowSkeleton} />)}
          </div>
        </section>
      )}
      {writerStore.failed && writers.length === 0 ? (
        <section className={styles.block} data-post-studio-failed>
          <Button variant="accent2" size="S" onClick={() => { loadWriters().catch(() => notify({ type: 'error', title: t('list.loadFailed') })); }}>{t('list.retry')}</Button>
        </section>
      ) : null}
      {writerStore.loaded && writers.length === 0 && !writerStore.failed ? (
        <section className={feedsStyles.chooser} data-post-studio-empty>
          <div className={feedsStyles.chooserIcon}><QuillWrite01Icon size={32} /></div>
          <h2 className={feedsStyles.chooserTitle}>{t('empty.title')}</h2>
          <p className={feedsStyles.chooserDescription}>{t('empty.body')}</p>
          <div className={feedsStyles.chooserForm}>
            <Button variant="cta" className={feedsStyles.chooserPrimary} onClick={() => startNew('picker')}><MagicWand01Icon size={18} />{t('empty.start')}</Button>
            {!isSelfHostOriginPair() && <p className={styles.firstRun}>{t('empty.firstRun')}</p>}
            <div className={feedsStyles.chooserDivider}>{t('empty.divider')}</div>
            <ButtonSplit size="cta" className={feedsStyles.chooserPrimary} main={{ onClick: () => startNew('create'), children: <span>{t('empty.build')}</span> }} />
          </div>
        </section>
      ) : null}
      {writers.length > 0 ? (
        <section className={styles.block}>
          <div className={styles.blockHead}>
            <h2 className={styles.blockTitle}>{t('list.heading', { count: writers.length })}</h2>
            <div className={styles.headActions}>
              <Button variant="accent2" size="S" onClick={() => startNew('picker')}><UiGlyph name="template" size={16} />{t('list.ready')}</Button>
              <Button variant="primary" size="S" onClick={() => startNew('create')}><UiGlyph name="plus" size={16} />{t('list.add')}</Button>
            </div>
          </div>
          <div className={styles.writerList}>
            {presented.map(({ key, item: writer, state, order, exited }) => (
              <MotionItem key={key} state={state} order={order} exited={exited}>
                <WriterRow
                  writer={writer}
                  onRun={() => run(writer)}
                  running={runningIds.includes(writer.id)}
                  onEdit={() => setForm({ editing: writer })}
                  onToggle={(active) => toggle(writer, active)}
                  onDelete={() => remove(writer)}
                />
              </MotionItem>
            ))}
            <div ref={writersSentinel} />
          </div>
        </section>
      ) : null}
      <ReviewSection author={author} composer={composer} />
      <RunHistory />
      <GeneratedHistory author={author} composer={composer} />
      {explainer}
      {picked}
      {modal}
    </div>
  );
}

 
function ExplainerModal({ open, onGotIt, onClose }: { open: boolean; onGotIt: () => void; onClose: () => void }) {
  const t = useTranslations('dashboard.postStudio.explainer');
  const steps = [t('steps.pick'), t('steps.write'), t('steps.review')];
  return (
    <Modal
      open={open}
      title={t('title')}
      size="sm"
      closeLabel={t('close')}
      onClose={onClose}
      footer={<Button type="button" variant="primary" className={consentModal.accept} onClick={onGotIt}>{t('gotIt')}</Button>}
    >
      <div className={consentBody.body}>
        <p className={consentBody.intro}>{t('what')}</p>
        <div className={consentBody.callout}>
          <Info size={16} aria-hidden="true" className={consentBody.calloutIcon} />
          <p className={consentBody.calloutText}>{t('safety')}</p>
        </div>
        <ul className={consentBody.bullets}>
          {steps.map((step) => <li key={step}>{step}</li>)}
        </ul>
      </div>
    </Modal>
  );
}

 
const PRESETS: readonly { id: string; settings: Pick<WriterSettings, 'aboutKind' | 'shape' | 'postsPerRun' | 'schedule'> }[] = [
  { id: 'buildInPublic', settings: { aboutKind: 'profile', shape: 'liked', postsPerRun: 3, schedule: 'daily' } },
  { id: 'productSpotlight', settings: { aboutKind: 'product', shape: 'popular', postsPerRun: 3, schedule: 'weekly' } },
  { id: 'nicheTakes', settings: { aboutKind: 'profile', shape: 'popular', postsPerRun: 3, schedule: 'daily' } },
  { id: 'lessons', settings: { aboutKind: 'profile', shape: 'free', postsPerRun: 3, schedule: 'weekly' } },
  { id: 'bestOfAuthors', settings: { aboutKind: 'authors', shape: 'liked', postsPerRun: 3, schedule: 'daily' } },
];
 
function PresetPicker({ onClose, onPick }: { onClose: () => void; onPick: (settings: Partial<WriterSettings>) => Promise<void> }) {
  const t = useTranslations('dashboard.postStudio.picker');
  const tCreate = useTranslations('dashboard.postStudio.create');
  const author = authorOf(useComposerIdentity());
  const [selected, setSelected] = useState(0);
  const mainProduct = useMainProduct();
  const mainName = mainProduct ? (mainProduct.name ?? mainProduct.host) : '';
  const [now] = useState(() => Date.now());
  const use = useBusyPress(() => {
    const preset = PRESETS[selected]!;
    return onPick({ ...preset.settings, name: t(`writers.${preset.id}.name`) });
  });
  const choose = () => {
    const preset = PRESETS[selected]!;
    // A product preset without a main product is unavailable: the keyboard cannot create it either.
    if (preset.settings.aboutKind === 'product' && !mainProduct) return;
    use.press();
  };
  // Arrow keys move the selection and focus (radiogroup); Enter uses the selected writer.
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const step = event.key === 'ArrowRight' || event.key === 'ArrowDown' ? 1 : event.key === 'ArrowLeft' || event.key === 'ArrowUp' ? -1 : 0;
    if (step !== 0) {
      event.preventDefault();
      const next = (selected + step + PRESETS.length) % PRESETS.length;
      setSelected(next);
      event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="radio"]')[next]?.focus();
    } else if (event.key === 'Enter') {
      event.preventDefault();
      choose();
    }
  };
  return (
    <Modal open title={t('title')} size="md" onClose={onClose}
      footer={<><Button variant="ghostDanger" onClick={onClose}>{t('cancel')}</Button><Button variant="primary" loading={use.busy} onClick={choose}>{t('useWriter')}</Button></>}>
      <div role="radiogroup" aria-label={t('title')} className={styles.pickerTiles} onKeyDown={onKeyDown}>
        {PRESETS.map(({ id, settings }, index) => (
          <OptionTile key={id} role="radio" aria-checked={selected === index} tabIndex={selected === index ? 0 : -1} pressed={selected === index}
            unavailable={settings.aboutKind === 'product' && !mainProduct} lead={<AboutLead kind={settings.aboutKind} productLogo={mainProduct?.logoUrl ?? null} />}
            onClick={() => setSelected(index)}>
            <span className={styles.pickerName}>{t(`writers.${id}.name`)}</span>
            <span className={styles.pickerPreset}>
              {settings.aboutKind === 'authors'
                ? t('presetAuthors', { posts: settings.postsPerRun, schedule: tCreate(`when.${settings.schedule}`) })
                : t('preset', {
                  about: settings.aboutKind === 'profile' ? tCreate('about.profile') : mainName,
                  shape: tCreate(`shape.${settings.shape}`),
                  posts: settings.postsPerRun,
                  schedule: tCreate(`when.${settings.schedule}`),
                })}
            </span>
          </OptionTile>
        ))}
      </div>
      <p className={`${styles.fieldLabel} ${styles.pickerPreviewLabel}`}>{t('preview')}</p>
      <div className={styles.previewStack}>
        {PRESETS.map(({ id, settings }, index) => (
          <div key={id} className={styles.previewItem} data-active={selected === index ? 'true' : 'false'}>
            <GeneratedPostCard id={`preview-${id}`} text={t(`writers.${id}.example`)} now={now} author={author}
              header={<PostCardHeader icon={<WriterIcon name={writerIconFor(settings.aboutKind, settings.shape)} size={14} />}><span><b>{t(`writers.${id}.name`)}</b></span></PostCardHeader>} />
          </div>
        ))}
      </div>
    </Modal>
  );
}

 
function WriterRow({ writer, running, onRun, onEdit, onToggle, onDelete }: {
  writer: Writer;
  onRun: () => void;
  onEdit: () => void;
  onToggle: (active: boolean) => void;
  onDelete: () => void;
  running: boolean;
}) {
  const t = useTranslations('dashboard.postStudio');
  const c = useTranslations('dashboard.postStudio.create');
  const about = writer.aboutKind === 'profile' ? c('about.profile') : writer.aboutKind === 'product' ? c('about.product')
    : writer.aboutKind === 'authors' ? c('about.authors') : writer.aboutValue;
  const when = writer.schedule === 'onDemand' ? c('when.onDemand') : t('row.every', { when: c(`when.${writer.schedule}`), time: writer.time });
  const [now] = useState(() => Date.now());
  const nextRun = writer.active && writer.nextRunAt ? t('row.nextRun', { hours: Math.max(1, Math.ceil((Date.parse(writer.nextRunAt) - now) / 3_600_000)) }) : null;
  // An Authors writer has no shape: its summary leaves the shape out.
  const summary = running ? t('row.writing', { posts: writer.postsPerRun })
    : [about, writer.aboutKind === 'authors' ? null : c(`shape.${writer.shape}`), t('row.posts', { posts: writer.postsPerRun }), when, nextRun].filter(Boolean).join(' · ');
   
  const removeRef = useRef<HTMLButtonElement>(null);
  const runPress = useBusyPress(onRun);
  const pausePress = useBusyPress(() => onToggle(!writer.active));
  const removeArm = useArmConfirm(removeRef, onDelete, () => notify({ type: 'warning', title: t('list.deleteArmed') }));
  return (
    <article className={running ? `${styles.row} ${styles.rowRunning}` : styles.row} data-post-studio-row aria-busy={running || undefined}>
      <div className={styles.rowMain}>
        <span className={styles.rowName}><WriterIcon name={writer.icon} color={writer.color} size={16} className={styles.rowIcon} />{writer.name} {running ? <StatusPill tone="running"><span className={styles.runningDot} aria-hidden="true" />{t('runs.status.running')}</StatusPill> : <StatusPill tone={writer.active ? 'active' : 'paused'}>{t(writer.active ? 'row.active' : 'row.paused')}</StatusPill>}<AuthorWarningBadge authors={writer.authors} onEdit={onEdit} /></span>
        <span className={styles.rowMeta}>{summary}</span>
      </div>
      <div className={styles.rowActions}>
        <Button variant="accentOutline" size="S" loading={runPress.busy || running} onClick={runPress.press}><UiGlyph name="play" size={16} />{running ? t('row.running') : t('row.run')}</Button>
        <Button variant="icon" size="S" iconOnly aria-label={t(writer.active ? 'row.pause' : 'row.resume')} loading={pausePress.busy} disabled={running} onClick={pausePress.press}>
          {writer.active ? <Pause size={16} aria-hidden="true" /> : <Play size={16} aria-hidden="true" />}
        </Button>
        <Button variant="icon" size="S" iconOnly aria-label={t('row.edit')} disabled={running} onClick={onEdit}><Pencil size={16} aria-hidden="true" /></Button>
        <Button ref={removeRef} variant={removeArm.armed ? 'danger' : 'ghostDanger'} size="S" iconOnly={!removeArm.armed} disabled={running} aria-label={t('row.delete')} onClick={removeArm.press}><Trash2 size={16} aria-hidden="true" />{removeArm.armed ? t('list.deleteArm') : null}</Button>
      </div>
      {running ? <span className={styles.rowProgress} aria-hidden="true" /> : null}
    </article>
  );
}
