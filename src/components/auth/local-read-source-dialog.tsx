'use client';

import { useEffect, useId, useRef, useState, useTransition } from 'react';
import { useTranslations } from 'next-intl';
import { Check, CircleAlert } from 'lucide-react';
import { BrandMark } from '@/components/brand/logo';
import { Button } from '@/components/ui/button';
import { Modal } from '@/components/ui/modal';
import { useBusyPress } from '@/components/ui/use-busy-press';
import { useRouter } from '@/i18n/navigation';
import { dismissToast, notify } from '@/lib/toast';
import { SetupCopyRow } from './local-x-dialog';
import setup from './local-x-dialog.module.css';
import s from './local-read-source-dialog.module.css';

const endpoint = '/api/selfhost/x/read-choice';
type Choice = { handle: string; revision: string; configured: boolean; officialConfigured: boolean };
const sources = [
  { value: 'official', message: 'official' },
  { value: 'twitterapi', message: 'provider' },
] as const;
type Source = typeof sources[number]['value'];
type AccountChoice = Choice & { source: Source | null };
type Review = {
  onClose: (post?: Promise<Response>) => void;
  onRefresh: (signal: AbortSignal, stale: boolean) => Promise<AccountChoice | null | undefined>;
};

/** Account needs one live snapshot. Its cached sign-in identity cannot authorize a change. */
export async function readAccountChoice(signal: AbortSignal): Promise<AccountChoice | null> {
  const response = await fetch(endpoint, { cache: 'no-store', signal });
  const data = await response.json();
  if (response.status === 409 && data?.error === 'connection_unavailable') return null;
  const configured = data?.sources?.twitterapi?.configured;
  if (response.status !== 200 || typeof configured !== 'boolean' || typeof data.sources.official?.configured !== 'boolean'
    || (data.source !== null && !sources.some(item => item.value === data.source))
    || typeof data.revision !== 'string' || !/^[a-f0-9]{64}$/.test(data.revision)
    || (data.handle !== null && typeof data.handle !== 'string')) throw new Error();
  if (!data.handle?.trim()) return null;
  return { handle: data.handle, source: data.source, revision: data.revision, configured, officialConfigured: data.sources.official.configured };
}

function SourceOptions({ selected, disabled, onSelect }: {
  selected: Source | null; disabled: boolean; onSelect: (source: Source) => void;
}) {
  const t = useTranslations('localReadSource');
  // The phone and desktop copies can coexist while Modal hydrates.
  const name = useId();
  return <div className={s.content} role="radiogroup" aria-label={t('title')}>
    {sources.map(({ value, message }) => (
      <label key={value} className={s.option}>
        <input type="radio" name={name} value={value} checked={selected === value}
          disabled={disabled} aria-label={t(`${message}.title`)} onChange={() => onSelect(value)} />
        <span>
          <strong>{t(`${message}.title`)}</strong>
          <span>{t(`${message}.access`)}</span>
          <span>{t(`${message}.scope`)}</span>
        </span>
      </label>
    ))}
  </div>;
}

export function LocalReadSourceDialog({ choice, review }: { choice: Choice | null; review?: never }
  | { choice: AccountChoice; review: Review }) {
  const t = useTranslations('localReadSource');
  const dashboard = useTranslations('dashboard');
  const router = useRouter();
  const [refreshing, startTransition] = useTransition();
  const saved = review ? choice.source : null;
  const [selected, setSelected] = useState<Source | null>(saved);
  const [configured, setConfigured] = useState(choice?.configured);
  const [officialConfigured, setOfficialConfigured] = useState(choice?.officialConfigured);
  const readyToSave = selected === 'official' ? officialConfigured : selected === 'twitterapi' && configured;
  const [checking, setChecking] = useState<'check' | 'retryCheck' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const request = useRef<AbortController | null>(null);
  const post = useRef<Promise<Response> | undefined>(undefined);
  useEffect(() => () => request.current?.abort(), []);

  const failure = choice || refreshing ? error : t('failed');
  useEffect(() => {
    if (!failure) return;
    const id = notify({ type: 'error', title: failure });
    return () => dismissToast(id);
  }, [failure]);

  function refreshEntry() {
    if (!review) {
      setSelected(null);
      startTransition(() => router.refresh());
    }
  }

  async function recheck(signal: AbortSignal, stale: boolean) {
    if (!review) return refreshEntry();
    if (stale) setSelected(null);
    const next = await review.onRefresh(signal, stale);
    if (signal.aborted || !next) return;
    setConfigured(next.configured);
    setOfficialConfigured(next.officialConfigured);
    if (next.handle !== choice.handle || next.revision !== choice.revision || next.source !== saved) {
      setSelected(null);
    } else if (!stale && !next.configured) setError(t('missing'));
  }

  function cancelCheck() {
    request.current?.abort();
    request.current = null;
    setChecking(null);
    setError(null);
  }

  async function submit(save: boolean) {
    if (!choice || !selected || request.current || refreshing || (save && (!readyToSave || selected === saved))) return;
    const controller = new AbortController();
    request.current = controller;
    setError(null);
    if (!save) setChecking(error ? 'retryCheck' : 'check');
    try {
      if (review && !save) return await recheck(controller.signal, false);
      // A voluntary write can settle after dismissal. Account waits for it before reading back.
      const result = fetch(endpoint, save ? {
        method: 'POST', signal: review ? undefined : controller.signal, headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ source: selected, revision: choice.revision }),
      } : { cache: 'no-store', signal: controller.signal });
      if (review) post.current = result;
      const response = await result;
      if (controller.signal.aborted) return;
      if (save && response.ok) return review ? review.onClose(result) : refreshEntry();
      if (response.status === 401) return await recheck(controller.signal, true);
      const data = await response.json();
      if (controller.signal.aborted) return;
      if (response.status === 409) {
        if (data?.error === 'connection_unavailable' || data?.error === 'stale_revision') return await recheck(controller.signal, true);
        if (data?.error === 'official_unconfigured') {
          setOfficialConfigured(false);
          setError(t('officialMissing'));
          return;
        }
        if (['key_missing', 'key_invalid', 'cap_missing', 'cap_invalid'].includes(data?.error)) {
          setConfigured(false);
          setError(t('missing'));
          return;
        }
      }
      if (!response.ok || typeof data?.revision !== 'string') throw new Error();
      if (data.revision !== choice.revision) return refreshEntry();
      const ready = data.sources?.twitterapi?.configured;
      if (typeof ready !== 'boolean') throw new Error();
      setConfigured(ready);
      if (!ready) setError(t('missing'));
    } catch {
      if (!controller.signal.aborted) setError(t(save ? 'saveFailed' : 'failed'));
    } finally {
      if (!controller.signal.aborted) {
        request.current = null;
        post.current = undefined;
        setChecking(null);
      }
    }
  }

  const { press: confirm, busy: saving } = useBusyPress(() => submit(true));
  function close() {
    request.current?.abort();
    review?.onClose(post.current);
  }
  const alert = failure && <div className={s.line} role="alert">
    <CircleAlert size={16} aria-hidden="true" />{failure}
  </div>;
  const intro = !review ? 'intro' : !saved ? 'chooseIntro' : saved === 'official' ? 'officialIntro'
    : configured ? 'reviewIntro' : 'resume';

  return <>
    {!review && <div className={s.brand}><BrandMark /></div>}
    <Modal open {...(review ? { onClose: close } : { required: true as const })} size="compact"
      title={t(saved ? 'reviewTitle' : 'title')} footer={<>
      {review ? <Button type="button" variant="ghostDanger" onClick={close}>{t('cancelReview')}</Button> : (
        <form method="post" action="/api/auth/sign-out">
          <Button type="submit" variant="ghost">{dashboard('signOut')}</Button>
        </form>
      )}
      {choice ? <Button type="button" onClick={confirm} loading={saving || refreshing}
        disabled={!readyToSave || selected === saved || saving || refreshing}>
        <span className={setup.action}>{t(review ? 'confirmChoice' : 'confirm')}</span>
      </Button> : <Button type="button" onClick={refreshEntry} loading={refreshing} disabled={refreshing}>{t('retry')}</Button>}
    </>}>
      {choice ? <div className={s.content}>
        <div className={s.line}><Check size={16} aria-hidden="true" />{t('signedIn')} <strong>@{choice.handle}</strong></div>
        <p>{t(intro)}</p>
        <SourceOptions selected={selected} disabled={saving || refreshing}
          onSelect={source => { cancelCheck(); setSelected(source); }} />
        <p>{t('destination')}</p>
        {selected === 'official' && <>
          {officialConfigured
            ? <div className={s.line} role="status"><Check size={16} aria-hidden="true" />{t('officialReady')}</div>
            : <div className={s.panel}>{t('unavailable')}</div>}
          {alert}
        </>}
        {selected === 'twitterapi' && (configured ? <>
          <div className={s.line} role="status"><Check size={16} aria-hidden="true" />{t('ready')}</div>
          {alert}
        </> : <div className={s.panel}>
          <strong>{t('setup')}</strong>
          <p>{t('backup')}</p>
          <div className={setup.group}>
            <SetupCopyRow label={t('configure')} value="pnpm selfhost:configure twitterapi" copyCommand={t('copyConfigure')} />
          </div>
          <p>{t('terminal')}</p>
          <div className={setup.group}>
            <SetupCopyRow label={t('apply')} value="pnpm selfhost:up" copyCommand={t('copyApply')} />
          </div>
          <p>{t('restart')}</p>
          {alert}
          <div className={s.line}>
            <Button type="button" variant="secondary" size="S" loading={!!checking} disabled={!!checking}
              onClick={() => submit(false)}>{t(checking ?? (failure ? 'retryCheck' : 'check'))}</Button>
            {checking && <Button type="button" variant="ghost" size="S" onClick={cancelCheck}>{t('cancel')}</Button>}
          </div>
        </div>)}
      </div> : alert}
    </Modal>
  </>;
}
