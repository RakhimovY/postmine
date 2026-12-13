'use client';

import { useRef } from 'react';
import { useTranslations } from 'next-intl';
import { CreatorSearchPanel, CreatorSlots, useCreatorRemove } from '@/components/onboarding/creator-selection';
import onboardingStyles from '@/components/onboarding/onboarding.module.css';
import type { Creator } from '@/lib/onboarding/types';
import { AuthorWarningMark } from './author-warning';
import type { WriterAuthor } from './post-studio-form-modal';

/** An Authors writer takes up to five X authors (the Context and onboarding picker takes three). */
export const MAX_AUTHORS = 5;



export function AuthorsPicker({ authors, onChange }: { authors: WriterAuthor[]; onChange: (authors: WriterAuthor[]) => void }) {
  const t = useTranslations('dashboard.postStudio.authors');
  const slots = authors.map((author) => ({
    id: author.userId, name: author.name, handle: author.handle, avatarUrl: author.avatar,
    warning: <AuthorWarningMark status={author.status} />,
  }));
  const requestRemove = useCreatorRemove(slots, (id) => onChange(authors.filter((author) => author.userId !== id)),
    (handle) => t('removeConfirm', { handle }));
   
  const searchRef = useRef<HTMLInputElement>(null);
  return (
    <div className={`${onboardingStyles.creatorScope} ${onboardingStyles.compactPicker}`}>
      <CreatorSearchPanel candidates={[]} selected={slots} loading={false} disabled={false} max={MAX_AUTHORS} density="compact" inputRef={searchRef}
        onChoose={(creator: Creator) => onChange([...authors, { userId: creator.id, handle: creator.handle.replace(/^@/, ''), name: creator.name, avatar: creator.avatarUrl }])} />
      <div>
        <div className={onboardingStyles.groupLabel}>{t('selected', { count: authors.length, max: MAX_AUTHORS })}</div>
        <CreatorSlots selected={slots} onRemove={requestRemove} max={MAX_AUTHORS} density="compact" emptyLabel={t('emptySlot')}
          onEmptyClick={() => searchRef.current?.focus()} />
      </div>
    </div>
  );
}
