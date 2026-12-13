'use client';

/**
 * The two remix items of an own-post card's ⋮ menu: "Continue this post" and "Rephrase this post". Each opens the
 * composer with the post as the source and the chosen mode; `useRemixRun` runs that mode once on the composer's first
 * part, through the part's own rewrite state (the usual rewriting state, then the result in the empty part). A
 * composer with an unsaved draft refuses and says so (`draftFirst`), so the draft is never overwritten. Empty text or
 * no composer: no items.
 */
import { useEffect, useRef } from 'react';
import { PenLine, RefreshCw } from 'lucide-react';
import { useTranslations } from 'next-intl';
import type { ActionMenuItem } from '@/components/ui/dropdown-menu';
import type { RemixMode } from '@/lib/composer-remix/rules';
import { notify } from '@/lib/toast';
import { newPart } from './composer-model';
import { useComposerSurface } from './composer-surface';
import type { ComposerRemixSource } from './remix-source';

export function useRemixMenuItems(post: { postId: string; text: string }): ActionMenuItem[] {
  const t = useTranslations('dashboard.composer.remix');
  const composer = useComposerSurface();
  if (!composer || post.text.trim() === '') return [];
  const start = (mode: RemixMode) => {
    void composer.openComposer({ parts: [newPart('')], remix: { postId: post.postId, text: post.text, mode } }).then((opened) => {
      if (!opened) notify({ type: 'info', title: t('draftFirst') });
    });
  };
  return [
    { id: 'remix-continue', label: t('continuePost'), icon: <PenLine size={16} />, onSelect: () => start('continue') },
    { id: 'remix-rephrase', label: t('rephrasePost'), icon: <RefreshCw size={16} />, onSelect: () => start('rephrase') },
  ];
}

/**
 * The composer part runs the mode its source carries, once per open, on its first part (index 0, not read-only).
 * A ref keyed on the source object makes it run once, even on re-render or a double effect pass; the source is
 * cleared when the run starts.
 */
export function useRemixRun({ composer, propose, index, readOnly }: {
  composer: { remixSource: ComposerRemixSource | null; clearRemix(): void };
  propose: (send: () => Promise<Response>) => Promise<void>;
  index: number;
  readOnly: boolean;
}) {
  const ran = useRef<ComposerRemixSource | null>(null);
  const source = composer.remixSource;
  const clearRemix = composer.clearRemix;
  useEffect(() => {
    if (!source || index !== 0 || readOnly || ran.current === source) return;
    ran.current = source;
    clearRemix();
    void propose(() => fetch('/api/composer/remix', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ postId: source.postId, text: source.text, mode: source.mode }),
    }));
  }, [source, clearRemix, index, readOnly, propose]);
}
