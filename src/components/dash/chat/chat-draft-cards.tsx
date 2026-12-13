'use client';

import { useEffect, useState, type ReactNode } from 'react';
import { ComposerEngageCard } from '@/components/dash/composer/composer-lists';
import { useComposerIdentity, useComposerSurface } from '@/components/dash/composer/composer-surface';
import type { ComposerEntry } from '@/lib/composer-drafts/contract';
import styles from './chat.module.css';

/**
 * A composer draft (a thread, or a post the chat moved back to drafts) as the Drafts list shows it: the same card with its
 * footer, loaded by the entry's id. `fallback` shows while it loads or when it cannot be read.
 */
/** The draft's own card with its actions, once the answer is saved (`actionable`); until then the fallback cards show. */
export function ChatDraftCard({ id, actionable, fallback }: { id: string; actionable: boolean; fallback: ReactNode }) {
  const composer = useComposerSurface();
  const identity = useComposerIdentity();
  const [entry, setEntry] = useState<ComposerEntry | null>(null);

  useEffect(() => {
    let live = true;
    fetch(`/api/composer/drafts/${id}`, { cache: 'no-store' })
      .then((response) => (response.ok ? response.json() as Promise<ComposerEntry> : null))
      .then((loaded) => { if (live && loaded) setEntry(loaded); })
      .catch(() => undefined);
    return () => { live = false; };
  }, [id]);

  if (!actionable || !entry || !composer || !identity) return <>{fallback}</>;
  return <div className={styles.draftCard} data-chat-draft={id}>
    <ComposerEngageCard composer={composer} entry={entry} tab="drafts" identity={identity} selecting={false} selected={false}
      onToggleSelected={() => {}} previews={new Map()} previewsPending={new Set()} />
  </div>;
}
