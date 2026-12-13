'use client';

import { useEffect, useRef, useState } from 'react';
import { useTranslations } from 'next-intl';
import { notify } from '@/lib/toast';
import { Button } from '@/components/ui/button';
import { Textarea } from '@/components/ui/textarea';
import styles from './onboarding-context.module.css';
import { useTabMemory } from '@/components/dash/tab-memory';

/** Mounted by project key: a captured save can settle only in its original editor. */
export function ContextRulesEditor({ activeProjectId, customRules }: {
  activeProjectId: string; customRules: string | null;
}) {
  const t = useTranslations('dashboard.context');
  const memory = useTabMemory();
  const [draft, setDraft] = useState(customRules ?? '');
  const [saved, setSaved] = useState(customRules ?? '');
  const [busy, setBusy] = useState(false);
  const lock = useRef(false);
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const count = Array.from(draft).length;
  const normalized = draft.trim();
  const dirty = normalized !== saved;
  const save = async () => {
    if (lock.current || !dirty || count > 500) return;
    lock.current = true;
    setBusy(true);
    try {
      const response = await fetch('/api/projects/profile', {
        method: 'PATCH', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ projectId: activeProjectId, customRules: normalized || null }),
      });
      if (response.status === 401 || response.status === 403) memory?.retire();
      if (!response.ok) throw new Error('rules_save_failed');
      memory?.invalidateKey('context');
      if (!mounted.current) return;
      setDraft(normalized);
      setSaved(normalized);
    } catch {
      if (mounted.current && memory?.active !== false) notify({ type: 'error', title: t('rulesSaveError') });
    } finally {
      lock.current = false;
      if (mounted.current) setBusy(false);
    }
  };
  return <div className={styles.field}>
    <Textarea variant="panel" tall aria-label={t('rulesTitle')} value={draft}
      placeholder={t('rulesPlaceholder')} disabled={busy}
      onChange={(event) => setDraft(Array.from(event.currentTarget.value).slice(0, 500).join(''))} />
    <div className={styles.footer}>
      <div className={styles.footHint}>{t('rulesFootnote')}</div>
      <div className={styles.footActions}>
        <span className={styles.counter} data-ctx-counter>{count}/500</span>
        <Button type="button" variant="cta" disabled={!dirty || busy || count > 500}
          aria-busy={busy} onClick={() => void save()}><span>{t('save')}</span></Button>
      </div>
    </div>
  </div>;
}
