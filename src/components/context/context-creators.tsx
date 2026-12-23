'use client';

import { useState } from 'react';
import { useTranslations } from 'next-intl';
import { CreatorSearchPanel, CreatorSlots, useCreatorRemove } from '@/components/onboarding/creator-selection';
import { onboardingRequest } from '@/components/onboarding/use-onboarding-flow';
import onboardingStyles from '@/components/onboarding/onboarding.module.css';
import type { ContextCreator } from '@/lib/ai-context/types';
import type { Creator } from '@/lib/onboarding/types';
import { notify } from '@/lib/toast';
import { Button } from '@/components/ui/button';
import styles from './onboarding-context.module.css';
import { useTabMemory } from '@/components/dash/tab-memory';

const MAX_CREATORS = 3;

/** Mock "Inspiration from creators": the shared creator search and slots, opened by "+ Add creator" or an empty slot, at most three. */
export function ContextCreators({ activeProjectId, creators, onChanged }: {
  activeProjectId: string; creators: ContextCreator[]; onChanged: () => void;
}) {
  const t = useTranslations('dashboard.context');
  const onboardingT = useTranslations('onboarding');
  const memory = useTabMemory();
  const [adding, setAdding] = useState(false);
  const [candidates, setCandidates] = useState<Creator[]>([]);
  const [loadingCandidates, setLoadingCandidates] = useState(false);
  const [busy, setBusy] = useState(false);

  const openSearch = () => {
    setAdding(true); setLoadingCandidates(true);
    onboardingRequest<{ candidates: Creator[] }>(`/creators?${new URLSearchParams({ projectId: activeProjectId })}`)
      .then((result) => setCandidates(result.candidates))
      .catch(() => { setCandidates([]); notify({ type: 'error', title: onboardingT('error') }); })
      .finally(() => setLoadingCandidates(false));
  };

  const change = async (body: { add: string } | { remove: string }) => {
    if (busy) return false;
    setBusy(true);
    try {
      const response = await fetch('/api/context/creators', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ projectId: activeProjectId, ...body }),
      });
      if (response.status === 401 || response.status === 403) { memory?.retire(); return false; }
      if (!response.ok) {
        const { error } = await response.json().catch(() => ({ error: null })) as { error: string | null };
        notify({ type: 'error', title: t(error === 'unknown_creator' || response.status === 400 ? 'creatorNotFound' : 'creatorError') });
        return false;
      }
      memory?.invalidateKey('context');
      memory?.invalidateKey('context', ['style-guide'], true);
      onChanged();
      return true;
    } catch {
      notify({ type: 'error', title: t('creatorError') });
      return false;
    } finally { setBusy(false); }
  };

  const requestRemove = useCreatorRemove(creators, (id) => void change({ remove: id }), (handle) => t('removeConfirm', { handle }));

  const open = adding && creators.length < MAX_CREATORS;

  return <div className={styles.creatorsBlock} data-ctx-creators>
    <div className={styles.creatorsHead}>
      <h4 className={styles.creatorsTitle}>{t('creatorsTitle')}</h4>
      <p className={styles.creatorsHint}>{t('creatorsHint')}</p>
    </div>
    <div className={`${styles.creatorsList} ${onboardingStyles.creatorScope}`}>
      <div className={styles.creatorsRow}>
        <div className={styles.creatorsCount}>{t('selectedCreators', { count: creators.length })}</div>
        {creators.length < MAX_CREATORS ? <Button type="button" variant="link" disabled={busy}
          onClick={() => (adding ? setAdding(false) : openSearch())}>{t('addCreator')}</Button> : null}
      </div>
      <CreatorSlots selected={creators} onRemove={requestRemove} disabled={busy} onEmptyClick={() => { if (!adding) openSearch(); }} />
      <div className={styles.addPanel} data-open={open ? 'true' : 'false'} inert={!open}>
        <div className={styles.addPanelBody}>
          <div className={`${onboardingStyles.panel} ${onboardingStyles.creatorsPanel}`}>
            <CreatorSearchPanel candidates={candidates} selected={creators} loading={loadingCandidates} disabled={busy} projectId={activeProjectId}
              onChoose={(creator) => void change({ add: creator.handle }).then((ok) => { if (ok) setAdding(false); })} />
          </div>
        </div>
      </div>
    </div>
  </div>;
}
