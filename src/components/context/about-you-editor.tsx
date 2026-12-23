'use client';

import { useCallback, useEffect, useEffectEvent, useRef, useState, useSyncExternalStore } from 'react';
import { useTranslations } from 'next-intl';
import { readProjectAboutMe } from './about-me-profile-source';
import { readConfirmAboutMePending } from './confirm-about-me-mission';
import { notify } from '@/lib/toast';
import { missionsStore } from '@/components/dash/home/missions/missions-store';
import { resumeWaitingDaily } from '@/components/dash/post-studio/daily-ensure';
import { Skeleton } from '@/components/ui/skeleton';
import { Button } from '@/components/ui/button';
import { Textarea } from '@/components/ui/textarea';
import styles from './onboarding-context.module.css';
import { RetiredTabRead, TAB_MEMORY_MS, TabMemoryScopeError, useTabMemory } from '@/components/dash/tab-memory';



export function AboutYouEditor({ activeProjectId, onSettled }: { activeProjectId: string; onSettled?: () => void }) {
  const t = useTranslations('dashboard.profileScreen');
  const contextT = useTranslations('dashboard.context');
  const memory = useTabMemory();
  const known = memory?.peek<string>('context', ['about', activeProjectId]);
  const generation = useSyncExternalStore(
    useCallback((listener) => memory?.subscribe(listener) ?? (() => {}), [memory]),
    useCallback(() => memory?.generation('context', ['about', activeProjectId]) ?? 0, [memory, activeProjectId]),
    () => 0,
  );
  const [draft, setDraft] = useState<string | null>(known ?? null);
  const [saved, setSaved] = useState(known ?? '');
  const [confirmPending, setConfirmPending] = useState(false);
  const [busy, setBusy] = useState(false);
  const lock = useRef(false);
  const edits = useRef(0);
  const mounted = useRef(true);
  const reportLoadFailure = useEffectEvent(() => notify({ type: 'error', title: contextT('loadError') }));
  const settled = useEffectEvent(() => onSettled?.());
  const applyRead = useEffectEvent((aboutMe: string, version: number) => {
    if (!mounted.current || memory?.active === false || edits.current !== version || lock.current || draft !== null && draft !== saved) return;
    setDraft(aboutMe); setSaved(aboutMe);
  });

  useEffect(() => {
    mounted.current = true;
    const version = edits.current;
    void (memory ? memory.read('context', ['about', activeProjectId], TAB_MEMORY_MS, () => readProjectAboutMe(activeProjectId)) : readProjectAboutMe(activeProjectId)).then((aboutMe) => {
      applyRead(aboutMe, version);
      settled();
    }, (error: unknown) => {
      settled();
      if (error instanceof TabMemoryScopeError) memory?.retire();
      if (mounted.current && memory?.active !== false && !(error instanceof RetiredTabRead)) reportLoadFailure();
    });
    return () => { mounted.current = false; };
  }, [activeProjectId, memory, generation]);
  useEffect(() => {
    let current = true;
    // Mission eligibility remains a native read per mount/project, never a memory variant.
    void readConfirmAboutMePending().then((pending) => { if (current) setConfirmPending(pending); });
    return () => { current = false; };
  }, [activeProjectId]);

  const text = draft ?? '';
  const trimmed = text.trim();
  const dirty = draft !== null && text !== saved;
  const confirming = confirmPending && trimmed.length > 0;
  const enabled = draft !== null && !busy && (dirty || confirming);

  const save = async () => {
    if (lock.current || !enabled) return;
    lock.current = true;
    edits.current++;
    memory?.invalidateKey('context');
    memory?.invalidateKey('context', ['about', activeProjectId]);
    setBusy(true);
    try {
      const response = confirming
        ? await fetch('/api/context/about-me', {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ projectId: activeProjectId, aboutMe: text }),
        })
        : await fetch('/api/projects/profile', {
          method: 'PATCH', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ projectId: activeProjectId, aboutMe: text }),
        });
      if (response.status === 401 || response.status === 403) memory?.retire();
      if (!response.ok) throw new Error(String(response.status));
      memory?.invalidateKey('context');
      memory?.invalidateKey('context', ['about', activeProjectId]);
      missionsStore.refreshAfter('confirm_about_me');
      resumeWaitingDaily();
      if (!mounted.current) return;
      const stored = confirming ? trimmed : text;
      setDraft(stored);
      setSaved(stored);
      if (confirming) setConfirmPending(false);
    } catch {
      if (mounted.current && memory?.active !== false) notify({ type: 'error', title: t('aboutSaveError') });
    } finally {
      lock.current = false;
      if (mounted.current) setBusy(false);
    }
  };

  // UXR-2: until the read lands, the field and its footer keep their loaded geometry as skeleton space.
  if (draft === null) return <div className={styles.field}>
    <Skeleton className={styles.fieldSkeleton} height={160} radius={8} />
    <div className={styles.footer} style={{ height: 36 }} />
  </div>;
  return <div className={styles.field}>
    <Textarea variant="panel" tall data-about-field aria-label={contextT('aboutTitle')} value={text}
      placeholder={contextT('aboutPlaceholder')} disabled={busy}
      onChange={(event) => { edits.current++; setDraft(Array.from(event.currentTarget.value).slice(0, 500).join('')); }} />
    <div className={styles.footer}>
      <span className={styles.counter} data-ctx-counter>{t('aboutCounter', { count: Array.from(text).length })}</span>
      <Button type="button" variant="cta" disabled={!enabled} aria-busy={busy}
        onClick={() => void save()}><span>{contextT('save')}</span></Button>
    </div>
  </div>;
}
