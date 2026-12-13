'use client';

import { useState } from 'react';
import { useTranslations } from 'next-intl';
import { ArrowLeftRight, Check, CircleHelp } from 'lucide-react';
import { IconCopy, IconExternal, IconXLogo } from '@/components/app/icons';
import { BrandMark } from '@/components/brand/logo';
import { Button } from '@/components/ui/button';
import { Modal } from '@/components/ui/modal';
import { Hint } from '@/components/ui/tooltip';
import { useBusyPress } from '@/components/ui/use-busy-press';
import { notify } from '@/lib/toast';
import type { SetupState } from './local-x-setup';
import '@/app/app.css';
import s from './local-x-dialog.module.css';

export function SetupCopyRow({ label, value, copyCommand }: { label: string; value: string; copyCommand?: string }) {
  const t = useTranslations('login.localX');
  const copy = copyCommand ?? t('copyUrl', { label });
  const [copied, setCopied] = useState(false);
  const { press, busy } = useBusyPress(async () => {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
      notify({ type: 'success', title: t('copied') });
    } catch {
      setCopied(false);
      notify({ type: 'error', title: t('copyFailed') });
    }
  });
  return (
    <div className={s.row}>
      <span className={s.label}>{label}</span>
      <Hint label={copy}>
        <Button type="button" variant="icon" size="S" iconOnly aria-label={copy} onClick={press} loading={busy}>
          {copied ? <Check size={16} aria-hidden="true" /> : <IconCopy size={16} />}
        </Button>
      </Hint>
      <code>{copyCommand && <span aria-hidden="true">$ </span>}{value}</code>
    </div>
  );
}

export function LocalXInstructions({ callbacks }: { callbacks?: string }) {
  const t = useTranslations('login.localX');
  return (
    <>
      <div className={s.section}>
        <div className={s.create}>
          {t('create')}
          <Button asChild variant="secondary" size="S">
            <a href="https://console.x.com" target="_blank" rel="noopener noreferrer">
              {t('console')} <IconExternal size={14} />
            </a>
          </Button>
        </div>
        <div className={s.callbacks}>{callbacks ?? t('callbacks')}</div>
        <div className={s.group}>
          <SetupCopyRow label={t('signIn')} value="http://localhost:54364/auth/v1/callback" />
          <SetupCopyRow label={t('connection')} value="http://localhost:3004/api/oauth/x/callback" />
        </div>
      </div>
      <div className={s.section}>
        {t('configure')}
        <div className={s.group}>
          <SetupCopyRow copyCommand={t('copyCommand')} label={t('terminal')} value="pnpm selfhost:configure x" />
        </div>
        <p className={s.note}>{t('instructions')}</p>
      </div>
    </>
  );
}

export default function LocalXDialog({ state, busy, onCheck, onClose }: {
  state: SetupState | null;
  busy: boolean;
  onCheck: () => void;
  onClose: () => void;
}) {
  const [guide, setGuide] = useState(false);
  const t = useTranslations('login.localX');
  const common = useTranslations();
  if (!state) return null;

  const action = state === 'ready' ? common('login.x') : state === 'unknown' ? common('login.setupRetry') : t('check');
  return (
    <Modal
      open
      size="md"
      onClose={() => { setGuide(false); onClose(); }}
      title={
        <span className={s.title}>
          <span className={s.marks} aria-hidden="true">
            <span><IconXLogo size={18} /></span>
            <ArrowLeftRight size={16} />
            <span><BrandMark /></span>
          </span>
          {guide ? t('guide') : common('landing.hero.connectX')}
          <span className={s.note}>{t('subtitle')}</span>
        </span>
      }
      footer={
        <>
          <Button type="button" variant="ghost" size="S" onClick={() => setGuide(!guide)}>
            {!guide && <CircleHelp size={16} aria-hidden="true" />}
            <span className={s.action}>{guide ? common('login.back') : t('guide')}</span>
          </Button>
          <Button type="button" loading={busy} onClick={() => { setGuide(false); onCheck(); }}>
            <span className={s.action}>{action}</span>
          </Button>
        </>
      }
    >
      <div className={s.content}>
        {state !== 'setup' && <div role="status">{t(state)}</div>}
        {guide ? (
          <>
            <p>{t('register')}</p>
            <p>{t('credentials')}</p>
            <p>{t('backup')}</p>
            <p>{t('restart')}</p>
          </>
        ) : (
          <LocalXInstructions />
        )}
      </div>
    </Modal>
  );
}
