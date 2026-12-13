'use client';

import { Skeleton } from '@/components/ui/skeleton';
import styles from './reply-draft-lines.module.css';



export function ReplyDraftLines() {
  return <div className={styles.lines} aria-busy="true" data-reply-draft-pending>
    <Skeleton width="85%" height={16} />
    <Skeleton width="65%" height={16} />
  </div>;
}
