'use client';

import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { useTranslations } from 'next-intl';
import { Mic, Rss, Sparkles } from 'lucide-react';
import { IconChevronD, IconChevronR, IconXLogo } from '@/components/app/icons';
import { LocalReadSourceDialog, readAccountChoice } from '@/components/auth/local-read-source-dialog';
import { LocalXInstructions, SetupCopyRow } from '@/components/auth/local-x-dialog';
import type { XConnectionState } from '@/components/connections/x-connection-state';
import { Button } from '@/components/ui/button';
import { Modal } from '@/components/ui/modal';
import { Skeleton } from '@/components/ui/skeleton';
import { useBusyPress } from '@/components/ui/use-busy-press';
import { notify } from '@/lib/toast';
import setup from '@/components/auth/local-x-dialog.module.css';
import account from './account.module.css';
import s from './local-integrations.module.css';

const fields = ['xApp', 'openai', 'google', 'dictation'] as const;
type Settings = Record<typeof fields[number], boolean>;

async function readSettings(signal: AbortSignal): Promise<Settings> {
  const response = await fetch('/api/account/integrations', { cache: 'no-store', signal });
  if (!response.ok) throw new Error();
  const data = await response.json();
  if (!fields.every(key => typeof data?.[key] === 'boolean')) throw new Error();
  return data;
}

function useCheck<T>(read: (signal: AbortSignal) => Promise<T>, failure: string) {
  const [value, setValue] = useState<T | 'unknown'>();
  const request = useRef<AbortController | null>(null);
  const abort = () => request.current?.abort();
  useEffect(() => abort, []);

  async function refresh(signal: AbortSignal) {
    const result = await read(signal);
    if (signal.aborted) return;
    setValue(result);
    return result;
  }

  async function check(signal?: AbortSignal) {
    if (!signal) {
      abort();
      setValue(undefined);
      request.current = new AbortController();
      signal = request.current.signal;
    }
    try {
      return await refresh(signal);
    } catch {
      if (signal.aborted) return;
      setValue('unknown');
      notify({ type: 'error', title: failure });
    }
  }

  const retry = useBusyPress(() => check());
  return { value, check, refresh, abort, retry };
}

function Section({ title, icon, status, connected, children }: {
  title: string; icon: ReactNode; status: string | null; connected?: boolean; children: ReactNode;
}) {
  const id = useId();
  const [open, setOpen] = useState(false);
  return <div className={s.section}>
    <Button variant="row" type="button" aria-expanded={open} aria-controls={id} onClick={() => setOpen(!open)}>
      <span className={s.summary}>
        {icon}
        <span className={s.copy}>
          <strong>{title}</strong>
          <span className={connected ? s.connected : undefined}>
            {status ?? <Skeleton width="60%" height="1lh" />}
          </span>
        </span>
        <IconChevronD className={s.chevron} />
      </span>
    </Button>
    <div id={id} className={s.panel} inert={!open}>
      <div className={s.clip}><div className={s.details}>{children}</div></div>
    </div>
  </div>;
}

export function LocalIntegrations({ connection, handle }: { connection: XConnectionState | null; handle: string | null }) {
  const t = useTranslations('dashboard.account.integrations');
  const common = useTranslations();
  const [view, setView] = useState<'closed' | 'manage' | 'review'>('closed');
  const pending = useRef<Promise<Response> | undefined>(undefined);
  const config = useCheck(readSettings, t('checkFailed'));
  const confirmFailed = () => notify({ type: 'error', title: common('localReadSource.saveFailed') });
  const source = useCheck(async signal => {
    const response = pending.current && await pending.current.catch(() => undefined);
    if (signal.aborted) return null;
    pending.current = undefined;
    const next = await readAccountChoice(signal);
    if (!signal.aborted && response?.status === 409) confirmFailed();
    return next;
  }, t('readFailed'));

  function manage() {
    setView('manage');
    void config.check();
    void source.check();
  }
  function close() {
    config.abort();
    source.abort();
    setView('closed');
  }

  const settings = config.value === 'unknown' ? undefined : config.value;
  const choice = source.value === 'unknown' ? undefined : source.value;
  const readStatus = source.value === undefined ? null : source.value === 'unknown' ? t('unknown')
    : !choice ? t('readUnavailable') : !choice.source ? t('notSelected')
    : choice.source === 'official' ? t(choice.officialConfigured ? 'officialReady' : 'officialUnavailable') : t(choice.configured ? 'readReady' : 'readPaused');
  const status = (configured?: boolean) => t(configured === undefined ? 'unknown' : configured ? 'configured' : 'missing');
  const xStatus = !connection ? null
    : connection === 'connected' && handle ? t('connectedAs', { handle })
    : connection === 'reconnectRequired' ? t('reconnect') : common(`connections.xState.${connection}`);
  const provider = settings?.openai && settings.google ? t('both') : settings?.openai ? 'OpenAI' : settings?.google ? 'Google' : null;
  const aiStatus = provider ? t('chatConfigured', { provider }) : status(settings?.openai);

  return <div className={account.row}>
    <div className={account.rowCopy}><strong>{t('title')}</strong><p>{t('hint')}</p></div>
    <div>
      <Button variant="secondary" size="S" type="button" aria-haspopup="dialog" onClick={manage}>
        {t('manage')} <IconChevronR />
      </Button>
      {view === 'review' && choice ? <LocalReadSourceDialog choice={choice} review={{
        onClose(post) {
          setView('manage');
          if (post) {
            pending.current = post;
            void source.check();
          }
        },
        async onRefresh(signal, stale) {
          const next = stale ? await source.check(signal) : await source.refresh(signal);
          if (signal.aborted) return;
          // A failed recheck already raised its own toast. A null result means X is unavailable.
          if (stale && next !== undefined) confirmFailed();
          if (!next) setView('manage');
          return next;
        },
      }} /> : <Modal open={view !== 'closed'} title={t('title')} onClose={close} size="md"
        footer={<Button type="button" variant="cta" size="L" onClick={close}>{t('done')}</Button>}>
        <div className={s.intro}>
          <p>{t('description')}</p>
          {(config.value === 'unknown' || config.retry.busy) && <Button type="button" variant="secondary" size="S"
            loading={config.retry.busy} onClick={config.retry.press}>
            {common('login.setupRetry')}
          </Button>}
        </div>
        <div className={account.card} aria-busy={config.value === undefined || source.value === undefined}>
          <Section title="X" icon={<IconXLogo />} status={xStatus} connected={connection === 'connected'}>
            {config.value === undefined ? <Skeleton width="60%" height="1lh" /> : <p>{t('xApp', { status: status(settings?.xApp) })}</p>}
            <LocalXInstructions callbacks={common('login.localX.register')} />
          </Section>
          <Section title={t('readSource')} icon={<Rss />} status={readStatus}>
            <p>{t('readLimit')}</p>
            {choice === null && <p>{t('readAccount')}</p>}
            {choice?.source === 'twitterapi' && !choice.configured && <p>{common('localReadSource.resume')}</p>}
            {choice && <Button type="button" variant="secondary" size="S" onClick={() => setView('review')}>
              {t(choice.source ? 'review' : 'choose')}
            </Button>}
            {(source.value === 'unknown' || source.retry.busy) && <Button type="button" variant="secondary" size="S"
              onClick={source.retry.press} loading={source.retry.busy}>{t('retryRead')}</Button>}
          </Section>
          <Section title={t('ai')} icon={<Sparkles />} status={config.value === undefined ? null : t('optional', { status: aiStatus })}>
            <p>{t('chat')}</p>
            {config.value === undefined ? <Skeleton width="100%" height="4lh" /> : <div className={setup.group}>
              <SetupCopyRow label={t('key', { provider: 'OpenAI', status: status(settings?.openai) })}
                copyCommand={t('copy', { provider: 'OpenAI' })} value="pnpm selfhost:configure openai" />
              <SetupCopyRow label={t('key', { provider: 'Google', status: status(settings?.google) })}
                copyCommand={t('copy', { provider: 'Google' })} value="pnpm selfhost:configure google" />
            </div>}
            <p>{t('restart')}</p>
            <p>{t('models')}</p>
          </Section>
          <Section title={t('dictation')} icon={<Mic />} status={config.value === undefined ? null : t('optional', { status: status(settings?.dictation) })}>
            <p>{t('dictationSetup')}</p>
            <div className={setup.group}>
              <SetupCopyRow label={common('login.localX.terminal')}
                copyCommand={t('copy', { provider: 'Soniox' })} value="pnpm selfhost:configure soniox" />
            </div>
            <p>{t('restart')}</p>
            <p>{t('dictationLimit')}</p>
          </Section>
        </div>
      </Modal>}
    </div>
  </div>;
}
