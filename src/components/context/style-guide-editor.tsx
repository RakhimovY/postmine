'use client';

import { useCallback, useEffect, useEffectEvent, useRef, useState, useSyncExternalStore } from 'react';
import { useTranslations } from 'next-intl';
import { WandSparkles } from 'lucide-react';
import { Modal } from '@/components/ui/modal';
import { Skeleton } from '@/components/ui/skeleton';
import type { StyleGuide, StyleGuideFieldResult } from '@/lib/tone/style-guide';
import { STYLE_AUDIENCE_MAX_CHARS, STYLE_VOCABULARY_MAX_CHARS } from '@/lib/tone/style-limits';
import type { ContextCreator } from '@/lib/ai-context/types';
import { notify } from '@/lib/toast';
import { SectionIcon } from './section-icon';
import { ContextCreators } from './context-creators';
import styles from './onboarding-context.module.css';
import { Button } from '@/components/ui/button';
import { Textarea } from '@/components/ui/textarea';
import { RetiredTabRead, TAB_MEMORY_MS, TabMemoryScopeError, useTabMemory } from '@/components/dash/tab-memory';

type Field = 'audience' | 'styleVocabulary';
type StyleGuideRead = { guide: StyleGuide; pollStartedAt: number | null };
const LIMITS: Record<Field, number> = { audience: STYLE_AUDIENCE_MAX_CHARS, styleVocabulary: STYLE_VOCABULARY_MAX_CHARS };
const POLL_MS = 3000;
const POLL_LIMIT_MS = 120_000;



export function StyleGuideEditor({ activeProjectId, creators, onCreatorsChanged, onSettled }: {
  activeProjectId: string; creators: ContextCreator[]; onCreatorsChanged: () => void; onSettled?: () => void;
}) {
  const t = useTranslations('dashboard.context');
  const memory = useTabMemory();
  const known = memory?.peek<StyleGuideRead>('context', ['style-guide']);
  const generation = useSyncExternalStore(
    useCallback((listener) => memory?.subscribe(listener) ?? (() => {}), [memory]),
    useCallback(() => memory?.generation('context', ['style-guide']) ?? 0, [memory]),
    () => 0,
  );
  const [guide, setGuide] = useState<StyleGuide | null>(known?.guide ?? null);
  const [drafts, setDrafts] = useState<Record<Field, string>>({ audience: known?.guide.audience ?? '', styleVocabulary: known?.guide.styleVocabulary ?? '' });
  const [regenerating, setRegenerating] = useState(known?.guide.regenerating ?? false);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const saved = useRef<Record<Field, string>>({ audience: known?.guide.audience ?? '', styleVocabulary: known?.guide.styleVocabulary ?? '' });
  const baseRev = useRef<Record<Field, number>>({ audience: known?.guide.audienceRev ?? 0, styleVocabulary: known?.guide.styleVocabularyRev ?? 0 });
  const pollStartedAt = useRef(known?.pollStartedAt ?? null);
  const latestSeq = useRef<Record<Field, number>>({ audience: 0, styleVocabulary: 0 });
  const conflicted = useRef<Record<Field, boolean>>({ audience: false, styleVocabulary: false });
  const stream = useRef<{ writer: string; seq: number } | null>(null);
  const mounted = useRef(true);
  const applied = useRef<StyleGuide | null>(known?.guide ?? null);
  const saveEpisode = useRef(false);
  const draftsRef = useRef(drafts);
  useEffect(() => { draftsRef.current = drafts; }, [drafts]);

  /** A server read replaces only fields without an unsaved draft; a dirty field keeps its draft and base. */
  const apply = useCallback((next: StyleGuide) => {
    if (applied.current === next) return;
    applied.current = next;
    setGuide(next);
    const merged = { ...draftsRef.current };
    for (const field of ['audience', 'styleVocabulary'] as const) {
      if (draftsRef.current[field] !== saved.current[field]) continue;
      merged[field] = next[field];
      saved.current[field] = next[field];
      baseRev.current[field] = field === 'audience' ? next.audienceRev : next.styleVocabularyRev;
    }
    draftsRef.current = merged;
    setDrafts(merged);
  }, []);

  const read = useCallback(async (force = true) => {
    const load = async (): Promise<StyleGuideRead> => {
      const response = await fetch(`/api/context/style-guide?projectId=${encodeURIComponent(activeProjectId)}`, { cache: 'no-store' });
      if (response.status === 401 || response.status === 403) throw new TabMemoryScopeError(response.status);
      if (!response.ok) throw new Error(String(response.status));
      const next = await response.json() as StyleGuide;
      const started = next.regenerating ? pollStartedAt.current ?? Date.now() : null;
      return { guide: next, pollStartedAt: started };
    };
    const next = memory ? await memory.read('context', ['style-guide'], TAB_MEMORY_MS, load, {
      force, settled: (value) => !value.guide.regenerating,
    }) : await load();
    pollStartedAt.current = next.pollStartedAt;
    return next.guide;
  }, [activeProjectId, memory]);

  const reportLoadFailure = useEffectEvent(() => notify({ type: 'error', title: t('loadError') }));
  const settled = useEffectEvent(() => onSettled?.());
  useEffect(() => {
    mounted.current = true;
    read(false).then((next) => { settled(); if (mounted.current && memory?.active !== false) { apply(next); setRegenerating(next.regenerating); } },
      (error: unknown) => {
        settled();
        if (error instanceof TabMemoryScopeError) memory?.retire();
        if (mounted.current && memory?.active !== false && !(error instanceof RetiredTabRead)) reportLoadFailure();
      });
    return () => { mounted.current = false; };
  }, [read, apply, memory, generation]);

  const persist = useCallback(async (edit: Partial<Record<Field, string>>) => {
    stream.current ??= { writer: crypto.randomUUID(), seq: 0 };
    const seq = ++stream.current.seq;
    const edits: Partial<Record<Field, { value: string; baseRev: number }>> = {};
    for (const [field, value] of Object.entries(edit) as Array<[Field, string]>) {
      edits[field] = { value, baseRev: baseRev.current[field] };
      latestSeq.current[field] = seq;
    }
    memory?.invalidateKey('context', ['style-guide'], true);
    try {
      const response = await fetch('/api/context/style-guide', {
        method: 'PATCH', keepalive: true, headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ projectId: activeProjectId, edits, writer: stream.current.writer, seq }),
      });
      if (response.status === 401 || response.status === 403) memory?.retire();
      if (!response.ok) throw new Error(String(response.status));
      memory?.invalidateKey('context', ['style-guide'], true);
      const { results } = await response.json() as { results: StyleGuideFieldResult[] };
      saveEpisode.current = false;
      let conflict = false;
      for (const result of results) {
        if (seq < latestSeq.current[result.field]) continue; // a newer request for this field is the authority
        baseRev.current[result.field] = result.rev;
        if (result.accepted || result.value === edit[result.field]) {
          saved.current[result.field] = edit[result.field] ?? result.value;
        } else {
          // Another writer changed the field since our base: keep the draft, never rebase it silently.
          saved.current[result.field] = result.value;
          conflicted.current[result.field] = true;
          conflict = true;
        }
      }
      if (conflict && mounted.current) notify({ type: 'error', title: t('styleConflict') });
    } catch {
      if (!saveEpisode.current && memory?.active !== false) {
        saveEpisode.current = true;
        notify({ type: 'error', title: t('styleSaveError') });
      }
    }
  }, [activeProjectId, t, memory]);

  const pendingEdit = () => {
    const edit: Partial<Record<Field, string>> = {};
    for (const field of ['audience', 'styleVocabulary'] as const) {
      if (!conflicted.current[field] && draftsRef.current[field] !== saved.current[field]) edit[field] = draftsRef.current[field];
    }
    return Object.keys(edit).length ? edit : null;
  };
  const flush = useEffectEvent(() => {
    const edit = pendingEdit();
    if (edit) void persist(edit);
  });
  useEffect(() => {
    const onHide = () => flush();
    window.addEventListener('pagehide', onHide);
    return () => { window.removeEventListener('pagehide', onHide); flush(); };
  }, []);
  useEffect(() => {
    if (!guide) return;
    const timer = setTimeout(() => flush(), 800);
    return () => clearTimeout(timer);
  }, [drafts, guide]);

  // An accepted Re-generate is polled until the attempt settles (bounded by the writer deadline).
  useEffect(() => {
    if (!regenerating) return;
    const started = pollStartedAt.current ?? Date.now();
    let timer: ReturnType<typeof setTimeout>;
    const tick = async () => {
      if (Date.now() - started > POLL_LIMIT_MS) { setRegenerating(false); return; }
      try {
        const next = await read();
        if (!mounted.current) return;
        if (!next.regenerating || Date.now() - started > POLL_LIMIT_MS) {
          apply(next);
          setRegenerating(false);
          if (!next.regenerating) notify(next.lastRun === 'completed'
            ? { type: 'success', title: t('regenerated') } : { type: 'error', title: t('regenerateError') });
          return;
        }
      } catch (error) {
        if (error instanceof TabMemoryScopeError) memory?.retire();
        // The native next tick retries within the unchanged bound.
      }
      if (Date.now() - started > POLL_LIMIT_MS) { setRegenerating(false); return; }
      timer = setTimeout(() => void tick(), POLL_MS);
    };
    timer = setTimeout(() => void tick(), POLL_MS);
    return () => clearTimeout(timer);
  }, [regenerating, read, apply, t]);

  const regenerate = async (overwrite: boolean) => {
    setConfirmOpen(false);
    const edit = pendingEdit();
    if (edit) await persist(edit);
    setRegenerating(true);
    pollStartedAt.current = Date.now();
    memory?.invalidateKey('context', ['style-guide'], true);
    try {
      const response = await fetch('/api/context/style-guide', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ projectId: activeProjectId, overwrite }),
      });
      if (response.status === 401 || response.status === 403) memory?.retire();
      if (response.status !== 202) throw new Error(String(response.status));
      memory?.invalidateKey('context', ['style-guide'], true);
    } catch {
      if (memory?.active === false) return;
      if (mounted.current) setRegenerating(false);
      notify({ type: 'error', title: t('regenerateError') });
    }
  };
  const start = () => {
    const edited = Boolean(guide && (guide.audienceEdited || guide.styleVocabularyEdited)) || pendingEdit() !== null;
    if (edited) setConfirmOpen(true); else void regenerate(false);
  };
  const regenerateButton = (variant: 'mobile' | 'desktop') => <div className={variant === 'mobile' ? styles.regenerateMobileSlot : styles.regenerateDesktopSlot}>
    <Button type="button" variant="link" data-ctx-regenerate={variant}
      disabled={!guide || regenerating} aria-busy={regenerating} onClick={start}>
      <span className={styles.regenerateLabel}><WandSparkles size={14} aria-hidden="true" />{regenerating ? t('regenerating') : t('regenerate')}</span>
    </Button>
  </div>;

  return <><div className={styles.cardStackFull}>
    <div className={styles.cardStack}>
      <div className={styles.header} data-ctx-header>
        <SectionIcon icon={WandSparkles} />
        <div className={styles.headerText}>
          <div className={styles.titleRow}><h3 className={styles.title}>{t('styleGuideTitle')}</h3>{regenerateButton('mobile')}</div>
          <p className={styles.hint}>{t('styleGuideHint')}</p>
        </div>
        {regenerateButton('desktop')}
      </div>
      <div className={styles.cardStack} data-ctx-style-fields>
        {(['audience', 'styleVocabulary'] as const).map((field) => <div key={field} className={styles.field}>
          <div className={styles.fieldHead}>
            <label className={styles.label} htmlFor={`style-${field}`}>{t(field === 'audience' ? 'audienceLabel' : 'styleLabel')}</label>
            {guide ? <span className={styles.counter} data-ctx-counter>{Array.from(drafts[field]).length}/{LIMITS[field]}</span> : <span className={styles.counterSlot} />}
          </div>
          {guide ? <Textarea variant="panel" id={`style-${field}`} value={drafts[field]}
            placeholder={t(field === 'audience' ? 'audiencePlaceholder' : 'stylePlaceholder')}
            onChange={(event) => {
              const value = Array.from(event.currentTarget.value).slice(0, LIMITS[field]).join('');
              conflicted.current[field] = false; // the user's new edit is a deliberate save over the newer version
              setDrafts((current) => ({ ...current, [field]: value }));
            }} />
          : /* UXR-2: skeleton in the loaded field's box; the title row keeps the counter's slot until the text arrives. */
            <Skeleton className={styles.fieldSkeleton} height={120} radius={8} />}
        </div>)}
      </div>
    </div>
    <ContextCreators activeProjectId={activeProjectId} creators={creators} onChanged={onCreatorsChanged} />
  </div>
  {/* Outside the stack: its closed wrappers must not take a `space-y-4` margin. */}
  <Modal open={confirmOpen} title={t('overwriteTitle')} onClose={() => setConfirmOpen(false)} closeLabel={t('cancel')}
    footer={<>
      <Button type="button" variant="secondary" size="S" onClick={() => void regenerate(false)}><span>{t('keepEdits')}</span></Button>
      <button type="button" className="btn btn-accent btn-sm" onClick={() => void regenerate(true)}><span>{t('replaceEdits')}</span></button>
    </>}>
    <p className={styles.modalText}>{t('overwriteBody')}</p>
  </Modal></>;
}
