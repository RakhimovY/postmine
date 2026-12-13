'use client';

import { useLayoutEffect, useRef, useState } from 'react';
import { useTranslations } from 'next-intl';
import { Button } from '@/components/ui/button';
import { glassSuggestionIconPath, type GlassSuggestionIcon } from '@/design-system/glass-icons';
import type { NextStep } from '@/lib/chat/next-steps';
import { GlassIcon } from './glass-icon';
import styles from './chat.module.css';

/** The first suggestion icon whose keyword the chip text contains. The core sends text only, so the keyword decides the glass icon. */
const KEYWORDS: [RegExp, GlassSuggestionIcon][] = [
  [/schedul|calendar/i, 'schedule'], [/queue|slot/i, 'queue'], [/shorter|shorten|tighten|cut/i, 'shorten'],
  [/image|photo|picture/i, 'pictures'], [/credit|top up/i, 'credits'], [/reply|replies|mention/i, 'reply'],
  [/tone|voice/i, 'tone'], [/author|creator|study/i, 'author'], [/retry|again/i, 'retry'], [/variant|version/i, 'variants'],
];
export function suggestionIconOf(text: string): GlassSuggestionIcon {
  return KEYWORDS.find(([pattern]) => pattern.test(text))?.[1] ?? 'review';
}

function updateFades(tray: HTMLDivElement) {
  const left = Math.max(0, tray.scrollLeft);
  tray.toggleAttribute('data-more-start', left > 1);
  tray.toggleAttribute('data-more-end', tray.scrollWidth - tray.clientWidth - left > 1);
}

/** The next-step chips above the input: one row, scrolls sideways, fades on each side that has more. No close button. */
export function ChatNextSteps({ items, onPick, onConfirm }: { items: NextStep[]; onPick: (text: string) => void;
  /** A chip that runs a preview's confirm: it is spent once it succeeds. */
  onConfirm: (step: Extract<NextStep, { confirm: unknown }>) => Promise<boolean> }) {
  const t = useTranslations('chatPanel');
  const tray = useRef<HTMLDivElement>(null);
  const [spent, setSpent] = useState<string[]>([]);
  useLayoutEffect(() => {
    if (tray.current) updateFades(tray.current);
  }, [items]);
  return <div ref={tray} className={styles.suggestionTray} role="group" aria-label={t('nextSteps')}
    onScroll={(event) => updateFades(event.currentTarget)}>
    {items.filter((item) => typeof item === 'string' || !spent.includes(item.label)).map((item) => typeof item === 'string'
      ? <Button key={item} type="button" variant="secondary" size="S" className={styles.suggestion} onClick={() => onPick(item)}>
        <GlassIcon src={glassSuggestionIconPath(suggestionIconOf(item))} size={14} />
        <span>{item}</span>
      </Button>
      : <Button key={item.label} type="button" variant="primary" size="S" className={styles.suggestion} onClick={() => void onConfirm(item).then((ok) => { if (ok) setSpent((list) => [...list, item.label]); })}>
        <GlassIcon src={glassSuggestionIconPath('schedule')} size={14} />
        <span>{item.label}</span>
      </Button>)}
  </div>;
}
