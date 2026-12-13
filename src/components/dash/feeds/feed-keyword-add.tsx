'use client';

import { useId } from 'react';
import { useTranslations } from 'next-intl';
import { Button } from '@/components/ui/button';
import { notify } from '@/lib/toast';
import { FEED_KEYWORDS_MAX, FEED_KEYWORD_MAX, codePointLength } from './feed-format';
import type { FeedWriteResult } from './use-feeds-list';
import styles from './feeds.module.css';
import { X } from 'lucide-react';

/**
 * The keywords as chips, the one chip style for keywords (New feed, Filters). Each chip is the shared Button `chip` (DESIGN.md)
 * and removes its keyword when pressed; the last keyword cannot be removed. Nothing renders for zero keywords (no empty box).
 */
export function FeedKeywordChips({ keywords, disabled, pendingKeyword, onRemove, removeLabel }: {
  keywords: string[];
  disabled?: boolean;
  /** The keyword whose removal is in flight (its chip is busy). */
  pendingKeyword?: string | null;
  onRemove: (keyword: string) => void;
  removeLabel: (keyword: string) => string;
}) {
  if (keywords.length === 0) return null;
  return <div className={styles.keywordChips}>
    {keywords.map((keyword) => <Button key={keyword} type="button" variant="chip" aria-label={removeLabel(keyword)}
      disabled={disabled || keywords.length <= 1} aria-busy={pendingKeyword === keyword || undefined}
      onClick={() => onRemove(keyword)}>
      {keyword}<X size={12} aria-hidden="true" />
    </Button>)}
  </div>;
}

/** Shared by the saved-keyword popover and the create/edit form. One bounded commit per action. */
export function FeedKeywordAdd({ keywords, draft, onDraftChange, onChange, disabled, busy, label }: {
  keywords: string[];
  draft: string;
  onDraftChange: (value: string) => void;
  onChange: (keywords: string[]) => void | Promise<FeedWriteResult>;
  disabled?: boolean;
  busy?: boolean;
  label?: string;
}) {
  const t = useTranslations('dashboard.feeds.dialog');
  const hintId = useId();
  const full = keywords.length >= FEED_KEYWORDS_MAX;
  const tooLong = draft.split(',').some((term) => codePointLength(term.trim()) > FEED_KEYWORD_MAX);
  const commit = (raw: string, keepRemainder = false) => {
    if (disabled || full) return;
    const parts = raw.split(',');
    let rest = keepRemainder ? parts.pop() ?? '' : '';
    const next = [...keywords];
    for (const part of parts) {
      const term = part.trim();
      if (!term || next.some((keyword) => keyword.toLowerCase() === term.toLowerCase())) continue;
      if (next.length >= FEED_KEYWORDS_MAX || codePointLength(term) > FEED_KEYWORD_MAX) {
        rest = rest ? `${rest}, ${term}` : term;
      } else next.push(term);
    }
    if (next.length !== keywords.length) {
      const result = onChange(next);
      if (result) {
        // Keep the raw submission, including comma remainder, until the write is acknowledged.
        onDraftChange(raw);
        void result.then((outcome) => { if (outcome.ok) onDraftChange(rest); });
        return;
      }
    }
    onDraftChange(rest);
  };
  return <>
    <form className={styles.keywordAdd} onSubmit={(event) => { event.preventDefault(); commit(draft); }}>
      <input aria-label={label ?? t('newKeyword')} placeholder={t('addKeyword')} value={draft}
        disabled={disabled || full} aria-invalid={tooLong || undefined} aria-describedby={full ? hintId : undefined}
        onChange={(event) => {
          const value = event.target.value;
          if (!tooLong && value.split(',').some((term) => codePointLength(term.trim()) > FEED_KEYWORD_MAX)) notify({ type: 'error', title: t('keywordTooLong') });
          if (value.includes(',')) commit(value, true);
          else onDraftChange(value);
        }} />
      <Button type="submit" size="S" disabled={disabled || full || !draft.trim() || tooLong} loading={busy}><span>{t('add')}</span></Button>
    </form>
    {full ? <p id={hintId} className={styles.fieldHint}>{t('keywordLimit')}</p> : null}
  </>;
}
