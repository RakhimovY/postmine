'use client';

import { useCallback, useEffect, useEffectEvent, useId, useRef, useState, useSyncExternalStore } from 'react';
import { useTranslations } from 'next-intl';
import { Button } from '@/components/ui/button';
import { Textarea } from '@/components/ui/textarea';
import { Modal } from '@/components/ui/modal';
import { Skeleton } from '@/components/ui/skeleton';
import { SwitchRow } from '@/components/ui/switch-row';
import { Switch } from '@/components/ui/switch';
import { notify } from '@/lib/toast';
import { feedsRequest, FeedsRequestError } from './feeds-api';
import styles from './reply.module.css';
import contextStyles from '@/components/context/onboarding-context.module.css';
import { RetiredTabRead, TAB_MEMORY_MS, useTabMemory } from '../tab-memory';

type ReplySettings = { customInstructions: string; includeAuthorName: boolean };



function useReplySettings(onSaved?: () => void, onSettled?: () => void) {
  const t = useTranslations('dashboard.feeds.replySettings');
  const settled = useEffectEvent(() => onSettled?.());
  const memory = useTabMemory();
  const known = memory?.peek<ReplySettings>('context', ['reply-settings']);
  const generation = useSyncExternalStore(
    useCallback((listener) => memory?.subscribe(listener) ?? (() => {}), [memory]),
    useCallback(() => memory?.generation('context', ['reply-settings']) ?? 0, [memory]),
    () => 0,
  );
  const [values, setValues] = useState<ReplySettings | null>(known ?? null);
  const [confirmed, setConfirmed] = useState<ReplySettings | null>(known ?? null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<'read' | 'save' | null>(null);
  const lock = useRef(false);
  const edits = useRef(0);
  const mounted = useRef(true);
  const messages = useRef(t);
  useEffect(() => { messages.current = t; });
  const applyRead = useEffectEvent((next: ReplySettings, version: number) => {
    const dirty = values && confirmed && (values.customInstructions.trim() !== confirmed.customInstructions || values.includeAuthorName !== confirmed.includeAuthorName);
    if (!mounted.current || memory?.active === false || edits.current !== version || lock.current || dirty) return;
    setValues(next); setConfirmed(next);
  });
  const load = async () => {
    setError(null);
    memory?.invalidateKey('context', ['reply-settings'], true);
    const version = edits.current;
    try {
      const read = () => feedsRequest<ReplySettings>('/api/feeds/reply/settings', { method: 'GET' });
      const next = memory ? await memory.read('context', ['reply-settings'], TAB_MEMORY_MS, read) : await read();
      if (mounted.current && memory?.active !== false && edits.current === version && !lock.current) { setValues(next); setConfirmed(next); }
    } catch (error) {
      if (error instanceof FeedsRequestError && (error.status === 401 || error.status === 403)) memory?.retire();
      if (mounted.current && memory?.active !== false && !(error instanceof RetiredTabRead)) { setError('read'); notify({ type: 'error', title: t('failed') }); }
    }
  };
  useEffect(() => {
    mounted.current = true;
    let cancelled = false;
    const version = edits.current;
    const read = () => feedsRequest<ReplySettings>('/api/feeds/reply/settings', { method: 'GET' });
    void (memory ? memory.read('context', ['reply-settings'], TAB_MEMORY_MS, read) : read()).then((next) => {
      settled();
      if (!cancelled) applyRead(next, version);
    }, (error: unknown) => {
      settled();
      if (error instanceof FeedsRequestError && (error.status === 401 || error.status === 403)) memory?.retire();
      if (!cancelled && memory?.active !== false && !(error instanceof RetiredTabRead)) { setError('read'); notify({ type: 'error', title: messages.current('failed') }); }
    });
    return () => { cancelled = true; mounted.current = false; };
  }, [memory, generation]);
  const save = async () => {
    if (!values || lock.current) return;
    lock.current = true;
    setSaving(true);
    edits.current++;
    memory?.invalidateKey('context', ['reply-settings'], true);
    setError(null);
    try {
      const next = await feedsRequest<ReplySettings>('/api/feeds/reply/settings', { method: 'PATCH', body: values });
      memory?.invalidateKey('context', ['reply-settings'], true);
      if (!mounted.current) return;
      setValues(next);
      setConfirmed(next);
      onSaved?.();
    } catch (error) {
      if (error instanceof FeedsRequestError && (error.status === 401 || error.status === 403)) memory?.retire();
      if (mounted.current && memory?.active !== false) { setError('save'); notify({ type: 'error', title: t('failed') }); }
    } finally { lock.current = false; if (mounted.current) setSaving(false); }
  };
  const count = values ? Array.from(values.customInstructions).length : 0;
  const dirty = values && confirmed && (values.customInstructions.trim() !== confirmed.customInstructions
    || values.includeAuthorName !== confirmed.includeAuthorName);
  const setInstructions = (value: string) => {
    if (!values) return;
    edits.current++;
    setValues({ ...values, customInstructions: Array.from(value).slice(0, 500).join('') });
    setError(null);
  };
  const toggleName = () => { if (values) { edits.current++; setValues({ ...values, includeAuthorName: !values.includeAuthorName }); setError(null); } };
  return { t, values, saving, error, count, dirty, load, save, setInstructions, toggleName };
}

type ReplySettingsState = ReturnType<typeof useReplySettings>;

/** The modal body fields. Loaded markup has no wrapper elements, so the flex and flow rules are unchanged. */
function ReplySettingsFields({ s }: { s: ReplySettingsState }) {
  const { t, values, saving, error, count, load, setInstructions, toggleName } = s;
  return <div data-reply-settings="modal" className={styles.settingsForm} aria-busy={!values || undefined}>
    <p className={styles.settingsSubtitle}>{t('subtitle')}</p>
    <label data-reply-instructions className={styles.instructionsLabel}>
      <span>{t('instructions')}</span>
      {values ? <span data-reply-counter>{`${count}/500`}</span> : <Skeleton className={styles.counterSkeleton} />}
      {values
        ? <textarea data-reply-field className={styles.instructions} value={values.customInstructions} placeholder={t('placeholder')}
          disabled={saving} onChange={(event) => setInstructions(event.currentTarget.value)} />
        : <Skeleton className={styles.instructionsSkeleton} />}
    </label>
    <div data-reply-name className={styles.nameSetting}>
      <div><span>{t('includeName')}</span><p>{t('includeNameExample')}</p></div>
      {values
        ? <Switch hideLabel label={t('includeName')} checked={values.includeAuthorName} disabled={saving} onChange={toggleName} />
        : <Skeleton className={styles.toggleSkeleton} />}
    </div>
    {error === 'read' ? <Button variant="ghost" size="S" onClick={() => void load()}><span>{t('retry')}</span></Button> : null}
  </div>;
}

/** The modal's footer: Done, or its skeleton while the saved values load. */
function ReplySettingsDone({ s }: { s: ReplySettingsState }) {
  const { t, values, saving, save } = s;
  return <div data-reply-footer>
    {values
      ? <Button size="S" loading={saving} disabled={saving} onClick={() => void save()}><span>{t('done')}</span></Button>
      : <Skeleton className={styles.doneSkeleton} />}
  </div>;
}

/** The Context page's form (its own layout and classes; the Context page is not a modal). */
export function ReplySettingsForm({ onSaved, presentation = 'context', onSettled }: {
  onSaved?: () => void; presentation?: 'context'; onSettled?: () => void;
}) {
  const contextT = useTranslations('dashboard.context');
  const s = useReplySettings(onSaved, onSettled);
  const { t, values, saving, error, count, dirty, load, save, setInstructions, toggleName } = s;
  const fieldId = useId();
  return <div data-reply-settings={presentation} className={contextStyles.replyStack} aria-busy={!values || undefined}>
    {error === 'read' ? <Button variant="ghost" size="S" onClick={() => void load()}><span>{t('retry')}</span></Button> : null}
    <div data-reply-instructions className={contextStyles.field}>
      <label htmlFor={`${fieldId}-instructions`} className={contextStyles.label}>{t('instructions')}</label>
      {values
        ? <Textarea variant="panel" id={`${fieldId}-instructions`} data-reply-field value={values.customInstructions}
          placeholder={t('placeholder')} disabled={saving} onChange={(event) => setInstructions(event.currentTarget.value)} />
        : <Skeleton className={styles.instructionsSkeleton} />}
      <div className={contextStyles.footer}>
        <div className={contextStyles.footHint}>{contextT('replyFootnote')}</div>
        <div className={contextStyles.footActions}>
          {values ? <span data-reply-counter className={contextStyles.counter}>{`${count}/500`}</span> : <Skeleton className={styles.counterSkeleton} />}
          {values
            ? <button type="button" className={contextStyles.save} disabled={saving || !dirty} aria-busy={saving || undefined}
              onClick={() => void save()}><span>{contextT('save')}</span></button>
            : <Skeleton className={styles.saveSkeleton} />}
        </div>
      </div>
    </div>
    <SwitchRow data-reply-name label={t('includeName')} hint={t('includeNameExample')} checked={values?.includeAuthorName ?? false}
      loading={!values} disabled={saving} onChange={() => toggleName()} />
  </div>;
}

export function ReplySettingsModal({ onClose }: { onClose: () => void }) {
  const t = useTranslations('dashboard.feeds.replySettings');
  const s = useReplySettings(onClose);
  return <Modal open title={t('title')} onClose={onClose} size="sm" footer={<ReplySettingsDone s={s} />}>
    <ReplySettingsFields s={s} />
  </Modal>;
}
