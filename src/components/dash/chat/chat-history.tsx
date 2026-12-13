'use client';

import { Trash2 } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { Button } from '@/components/ui/button';
import { Skeleton } from '@/components/ui/skeleton';
import { TruncatedText } from '@/components/ui/truncated-text';
import type { ChatThreadSummary } from './chat-stream';
import styles from './chat.module.css';

/** The saved threads, newest first: open one, or delete it. `null` while the list loads. */
export function ChatHistory({ threads, onOpen, onDelete }: {
  threads: ChatThreadSummary[] | null;
  onOpen: (id: string) => void;
  onDelete: (id: string) => void;
}) {
  const t = useTranslations('chatPanel');
  if (threads === null) {
    return <div className={styles.history} aria-busy="true">
      {[0, 1, 2].map((row) => <Skeleton key={row} width="100%" height={44} />)}
    </div>;
  }
  if (threads.length === 0) return <p className={styles.caption}>{t('historyEmpty')}</p>;
  return <ul className={styles.history} data-chat-history>
    {threads.map((thread) => <li key={thread.id} className={styles.historyRow}>
      <Button type="button" variant="ghost" className={styles.historyItem} onClick={() => onOpen(thread.id)}>
        <TruncatedText text={thread.title}>{thread.title}</TruncatedText>
      </Button>
      <Button type="button" variant="ghost" size="S" iconOnly aria-label={t('deleteChat')} onClick={() => onDelete(thread.id)}>
        <Trash2 size={16} aria-hidden="true" />
      </Button>
    </li>)}
  </ul>;
}
