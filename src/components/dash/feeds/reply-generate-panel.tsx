'use client';

import { useRef, type MouseEvent } from 'react';
import { useTranslations } from 'next-intl';
import { Button } from '@/components/ui/button';
import { Hint } from '@/components/ui/tooltip';
import { Textarea } from '@/components/ui/textarea';
import { AI_ICONS } from '../composer/ai/ai-icons';
import { DictationButton } from '../composer/dictation/dictation-button';
import { insertAtCaret } from '../composer/dictation/insert-at-caret';
import aiStyles from '../composer/ai/ai.module.css';
import styles from './reply.module.css';
import { useProducts } from '@/components/context/products/product-model';

/** The Generate-reply tones, in the grid order the dashboard ships. */
export const REPLY_TONES = ['engaging', 'humorous', 'creative', 'sarcastic', 'inspirational', 'concise'] as const;
export type ReplyTone = (typeof REPLY_TONES)[number];

/**
 * The Generate-reply panel body (DESIGN.md "ReplyGeneratePanel"): thoughts, the Tone heading, the 2-column icon+name tone
 * grid and Generate. The caller owns the popup chrome (the Popover popup and its classes), the state and what generate does.
 * Markup, classes and copy are the dashboard's, moved unchanged; the extension popup reuses them as they are.
 */
export function ReplyGeneratePanel({ thoughts, onThoughtsChange, tone, onToneChange: setTone, busy, generateDisabled = false, generateBusy = false, onGenerate, pitch, onPitchChange, onOpenContext }: {
  thoughts: string;
  onThoughtsChange: (value: string) => void;
  tone: ReplyTone;
  onToneChange: (value: ReplyTone) => void;
  busy: boolean;
  /** The Generate control is held while a caller's prerequisite runs (the Engage consent check); `generateBusy` also shows it busy. */
  generateDisabled?: boolean;
  generateBusy?: boolean;
  onGenerate: (event: MouseEvent<HTMLButtonElement>) => void;
  /** Pitch is a toggle of its own, independent of the tone; with no product it opens Context instead. */
  pitch: boolean;
  onPitchChange: (value: boolean) => void;
  onOpenContext: () => void;
}) {
  const t = useTranslations('dashboard.feeds.reply');
  const aiT = useTranslations('dashboard.composer.ai');
  const hasProduct = useProducts().length > 0;
  const thoughtsRef = useRef<HTMLTextAreaElement>(null);
  return <>
    <div className={styles.thoughtsBox}>
      <Textarea ref={thoughtsRef} className={styles.thoughts} placeholder={t('thoughts')} aria-label={t('thoughts')} value={thoughts} disabled={busy} onChange={(event) => onThoughtsChange(Array.from(event.currentTarget.value).slice(0, 500).join(''))} />
      <div className={styles.thoughtsTools}>
        <DictationButton toggles={false} disabled={busy} onText={(text) => {
          const node = thoughtsRef.current;
          const start = node?.selectionStart ?? thoughts.length;
          const end = node?.selectionEnd ?? start;
          const next = insertAtCaret(thoughts, { start, end }, text, 500);
          onThoughtsChange(next.value);
          requestAnimationFrame(() => node?.setSelectionRange(next.caret, next.caret));
        }} />
      </div>
    </div>
    <span className={`${aiStyles.sectionHeading} ${styles.toneHeading}`}>{t('tone')}</span>
    <div className={styles.tones}>
      {REPLY_TONES.map((value) => { const Icon = AI_ICONS[value]; return <Button key={value} type="button" variant="tone" aria-pressed={tone === value} disabled={busy} onClick={() => setTone(value)}><Icon size={16} />{aiT(`action.${value}`)}</Button>; })}
    </div>
    <span className={`${aiStyles.sectionHeading} ${styles.toneHeading}`}>{t('goal')}</span>
    <Hint label={t('pitchHint')} disabled={hasProduct}>
      <Button type="button" variant="tone" tone="pitch" className={styles.pitchToggle} aria-pressed={hasProduct && pitch} data-muted={!hasProduct || undefined} disabled={busy}
        onClick={() => (hasProduct ? onPitchChange(!pitch) : onOpenContext())}><AI_ICONS.pitch size={16} />{t('pitch')}</Button>
    </Hint>
    <Button type="button" variant="primary" size="S" className={styles.generateButton} disabled={busy || generateDisabled} aria-busy={busy || generateBusy || undefined} onClick={onGenerate}><span>{t('generate')}</span></Button>
  </>;
}
