'use client';

import { Popover } from '@base-ui/react/popover';
import { Button } from '@/components/ui/button';
import { AI_ICONS } from './ai/ai-icons';
import { useTranslations } from 'next-intl';
import { useMemo, useState } from 'react';
import { Hint } from '@/components/ui/tooltip';
import { ColumnTabs } from '@/components/ui/column-tabs';
import { MOBILE_QUERY } from '@/components/ui/modal';
import styles from './composer.module.css';
import { EMOJI_CATEGORIES, EMOJI_SKIN_TONES, type EmojiCategory } from './emoji-data';
import { usePopoverGutter } from './popover-gutter';



export function EmojiPicker({ onPick, side = 'bottom', align = 'end', alignOffset = 0, collisionAvoidance, width = 352, mobileWidth = width, catalogue = EMOJI_CATEGORIES, mobileCatalogue, initialCategory = catalogue[0].id, dense = false, closeOnPick = false, skinToneLabel, open: controlledOpen, onOpenChange, anchor, hideTrigger = false }: {
  onPick: (emoji: string) => void;
  side?: 'top' | 'bottom';
  align?: 'start' | 'end';
  alignOffset?: number;
  collisionAvoidance?: React.ComponentProps<typeof Popover.Positioner>['collisionAvoidance'];
  width?: number;
  mobileWidth?: number;
  catalogue?: readonly EmojiCategory[];
  mobileCatalogue?: readonly EmojiCategory[];
  skinToneLabel?: string;
  initialCategory?: string | null;
  dense?: boolean;
  closeOnPick?: boolean;
  /** Controlled open (the phone ⋯ menu opens the picker without its row button). */
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  /** The element the popover positions against when there is no row trigger. */
  anchor?: Element | null;
  hideTrigger?: boolean;
}) {
  const t = useTranslations('dashboard.composer');
  const [localOpen, setLocalOpen] = useState(false);
  const open = controlledOpen ?? localOpen;
  const setOpen = (next: boolean) => { if (controlledOpen === undefined) setLocalOpen(next); onOpenChange?.(next); };
  const [category, setCategory] = useState(initialCategory);
  const [mobile, setMobile] = useState(false);
  const [skinTone, setSkinTone] = useState(0);
  const gutter = usePopoverGutter();
  const categories = mobile && mobileCatalogue ? mobileCatalogue : catalogue;
  const [query, setQuery] = useState('');
  const needle = query.trim().toLowerCase();

  const groups = useMemo(() => categories
    .filter((group) => needle !== '' || category === null || group.id === category)
    .map((group) => ({
      ...group,
      items: needle === '' ? group.items : group.items.filter((item) => item.keywords.includes(needle) || group.label.toLowerCase().includes(needle)),
    }))
    .filter((group) => group.items.length > 0), [categories, category, needle]);

  return (
    <Popover.Root open={open} onOpenChange={(next) => { if (next) setMobile(window.matchMedia(MOBILE_QUERY).matches); setOpen(next); }}>
      <span className={styles.toolSlot}>
      {hideTrigger ? null : <Hint label={t('toolbar.emoji')} disabled={open}>
        <Popover.Trigger render={<Button variant="tool" aria-label={t('toolbar.emoji')} data-composer-tool="emoji" />}>
          <AI_ICONS.emoji />
        </Popover.Trigger>
      </Hint>}
      </span>
      <Popover.Portal>
        <Popover.Positioner side={side} align={align} alignOffset={alignOffset} collisionAvoidance={collisionAvoidance} sideOffset={8} collisionPadding={gutter} className={styles.positioner} anchor={anchor ?? undefined}>
          <Popover.Popup className={`${styles.popover} ${styles.emoji}`} style={{ '--picker-width': `${width}px`, '--picker-mobile-width': `${mobileWidth}px` } as React.CSSProperties} aria-label={t('emoji.label')} data-composer-emoji data-dense={dense || undefined}>
            <ColumnTabs<string> ariaLabel={t('emoji.categories')} className={styles.emojiTabs} value={needle === '' && category !== null ? category : ''}
              onChange={(id) => { setCategory(id); setQuery(''); }}
              tabs={categories.map((group) => ({ id: group.id, label: group.label, icon: <span className={styles.emojiGlyph}>{group.icon}</span> }))} />
            <div className={styles.emojiSearchRow}>
            <input
              type="search"
              className={styles.emojiSearch}
              placeholder={t('emoji.search')}
              aria-label={t('emoji.search')}
              value={query}
              onChange={(event) => setQuery(event.currentTarget.value)}
            />
              {mobile && skinToneLabel ? <button type="button" className={styles.emojiSkinTone} style={{ backgroundColor: EMOJI_SKIN_TONES[skinTone].color }} aria-label={skinToneLabel} onClick={() => setSkinTone((current) => (current + 1) % EMOJI_SKIN_TONES.length)} /> : null}
            </div>
            <div className={styles.emojiResults}>
              {groups.length === 0 ? <p className={styles.emojiEmpty}>{t('emoji.none')}</p> : groups.map((group) => (
                <div key={group.id}>
                  <strong className={styles.emojiHeading}>{group.label}</strong>
                  <div className={styles.emojiGrid}>
                    {group.items.map((item, index) => (
                      <button key={`${group.id}-${index}`} type="button" className={styles.emojiCell} aria-label={item.emoji} onClick={() => {
                        const modifier = EMOJI_SKIN_TONES[skinTone].modifier;
                        onPick(modifier && /^[👍👏🙌🙏💪👋👌✌🤞🫶]/u.test(item.emoji) ? item.emoji.replace('\uFE0F', '') + modifier : item.emoji);
                        if (closeOnPick) setOpen(false);
                      }}>
                        {item.emoji}
                      </button>
                    ))}
                  </div>
                </div>
              ))}
            </div>
          </Popover.Popup>
        </Popover.Positioner>
      </Popover.Portal>
    </Popover.Root>
  );
}
