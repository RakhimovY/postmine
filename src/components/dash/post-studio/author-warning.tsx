'use client';

import { useState } from 'react';
import { useTranslations } from 'next-intl';
import { TriangleAlert } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Hint } from '@/components/ui/tooltip';
import { Popover } from '@/components/ui/popover';
import type { StudioAuthorStatus } from '@/lib/post-studio/contract';
import type { WriterAuthor } from './post-studio-form-modal';
import styles from './post-studio.module.css';

/** An author is warned only when a run could not use it (unavailable or no_views). Pending and ok never show anything. */
export function isWarnedAuthor(status: StudioAuthorStatus | undefined): boolean {
  return status === 'unavailable' || status === 'no_views';
}

/** The warning mark beside a picker slot's author: a toggle tip names the reason, so touch reads it too (R5). */
export function AuthorWarningMark({ status }: { status: StudioAuthorStatus | undefined }) {
  const t = useTranslations('dashboard.postStudio.authors');
  if (!isWarnedAuthor(status)) return null;
  const reason = t(status === 'unavailable' ? 'reason.unavailable' : 'reason.noViews');
  return (
    <Hint label={reason} toggle>
      <Button variant="icon" size="S" iconOnly aria-label={reason}><span className={styles.warningGlyph}><TriangleAlert aria-hidden="true" /></span></Button>
    </Hint>
  );
}

/** The writer row's warning badge: one popover naming each warned author with its reason, and an Edit action that opens the form.
 * Nothing renders when no author is warned. */
export function AuthorWarningBadge({ authors, onEdit }: { authors: WriterAuthor[]; onEdit: () => void }) {
  const t = useTranslations('dashboard.postStudio.authors');
  const [open, setOpen] = useState(false);
  const warned = authors.filter((author) => isWarnedAuthor(author.status));
  if (warned.length === 0) return null;
  return (
    <Popover.Root open={open} onOpenChange={setOpen}>
      <Popover.Trigger render={<Button variant="icon" size="S" iconOnly aria-label={t('warnings.label')} />}>
        <span className={styles.warningGlyph}><TriangleAlert aria-hidden="true" /></span>
      </Popover.Trigger>
      { }
      <Popover.Panel layer="workspace" side="bottom" align="start" sideOffset={8} collisionPadding={8} aria-label={t('warnings.label')}>
        <div className={styles.warningPanel}>
          <p className={styles.warningTitle}>{t('warnings.title')}</p>
          <ul className={styles.warningList}>
            {warned.map((author) => (
              <li key={author.userId}><b>@{author.handle}</b> {t(author.status === 'unavailable' ? 'reason.unavailable' : 'reason.noViews')}</li>
            ))}
          </ul>
          <Button variant="accentOutline" size="S" onClick={() => { setOpen(false); onEdit(); }}>{t('warnings.edit')}</Button>
        </div>
      </Popover.Panel>
    </Popover.Root>
  );
}
