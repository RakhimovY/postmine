'use client';

import { Popover } from '@base-ui/react/popover';
import { ArrowLeft01Icon } from '@/components/ui/arrow-left-01-icon';
import { Loading03Icon } from '@/components/ui/loading-03-icon';
import { MagicWand01Icon } from '@/components/ui/magic-wand-01-icon';
import { MoreHorizontalIcon } from '@/components/ui/more-horizontal-icon';
import { ViewIcon } from '@/components/ui/view-icon';
import { ViewOffIcon } from '@/components/ui/view-off-icon';
import { Gif01Icon } from '@/components/ui/gif-01-icon';
import { SmileIcon } from '@/components/ui/smile-icon';
import { useTranslations } from 'next-intl';
import { useState, type ComponentType, type ReactNode } from 'react';
import { BarChartIcon } from '@/components/ui/bar-chart-icon';
import { Flag01Icon } from '@/components/ui/flag-01-icon';
import { HashtagIcon } from '@/components/ui/hashtag-icon';
import { Link01Icon } from '@/components/ui/link-01-icon';
import { ScanSearchIcon } from '@/components/ui/scan-search-icon';
import { TruncatedText } from '@/components/ui/truncated-text';
import { Hint } from '@/components/ui/tooltip';
import { Button } from '@/components/ui/button';
import { Switch } from '@/components/ui/switch';
import { fixTellsInstruction } from './ai-detection-client';
import { AiMenuHeading, AiMenuItemTip } from './ai/ai-menu';
import type { ComposerThreadOptions } from './composer-client';
import type { ComposerController } from './use-composer';
import styles from './composer.module.css';

type MenuIcon = ComponentType<{ size?: number; className?: string }>;

/** The running AI detection: the same icon slot, spinning. */
function SpinningIcon({ size, className }: { size?: number; className?: string }) {
  return <Loading03Icon size={size} className={`${styles.spin} ${className ?? ''}`} />;
}

/** One More options row: the shared AI menu item, with an optional description and trailing control. */
function MoreItem({ icon, label, description, hint, disabledHint, busy = false, trailing, onSelect }: {
  icon: MenuIcon;
  label: ReactNode;
  description?: string;
  /** A tooltip for an available item. */
  hint?: string;
  /** Set when the item is unavailable: the row stays hoverable so this reason shows. */
  disabledHint?: string | null;
  busy?: boolean;
  trailing?: ReactNode;
  onSelect: () => void;
}) {
  return (
    <AiMenuItemTip
      icon={icon}
      trailing={trailing}
      tip={busy ? null : disabledHint ?? hint}
      disabled={busy}
      aria-disabled={disabledHint || busy ? true : undefined}
      aria-busy={busy || undefined}
      onClick={() => { if (!disabledHint && !busy) onSelect(); }}
    >
      {label}
      {description ? <span className={styles.menuDescription}>{description}</span> : null}
    </AiMenuItemTip>
  );
}



export function MoreMenu({ composer, partId, pollBlockedHint, onAddPoll, onDisclosures, onFixTells, foldVisible, onToggleFold, phoneTools }: {
  composer: ComposerController;
  /** The part this menu belongs to: AI detection scores this part only (r10). */
  partId: string;
  /** Why this part cannot take a poll (media attached, a poll already there), or null. */
  pollBlockedHint: string | null;
  onAddPoll: () => void;
  onDisclosures: () => void;
   
  onFixTells: (instruction: string) => void;
  foldVisible: boolean;
  onToggleFold: () => void;
  /** Phone only: GIF and emoji live here, since the toolbar row has no room for their buttons. */
  phoneTools?: { gifBlockedHint: string | null; onGif: () => void; onEmoji: () => void };
}) {
  const t = useTranslations('dashboard.composer');
  const [open, setOpen] = useState(false);
  const [view, setView] = useState<'main' | 'numbering'>('main');
  const options = composer.draft.threadOptions;
  const setOption = (patch: Partial<ComposerThreadOptions>) => composer.setMeta({ threadOptions: { ...options, ...patch } });
  const close = (then: () => void) => () => { setOpen(false); then(); };
  const detection = composer.aiDetectionFor(partId);
  const partText = composer.draft.parts.find((part) => part.id === partId)?.text ?? '';
  const detectionLabel = detection.status === 'done'
    ? t('more.aiScore', { score: detection.score.toFixed(1), band: detection.label })
    : detection.status === 'stale'
      ? t('more.aiScoreStale', { score: detection.score.toFixed(1), band: detection.label })
      : detection.status === 'too_short'
        ? t('more.aiTooShort')
        : t('more.aiDetection');

  return (
    <Popover.Root open={open} onOpenChange={(next) => { setOpen(next); if (!next) setView('main'); }}>
      <span className={`${styles.toolSlot} ${styles.toolSlotSmall}`}>
      <Hint label={t('toolbar.more')} disabled={open}>
        <Popover.Trigger render={<Button variant="tool" aria-label={t('toolbar.more')} data-composer-tool="more" />}>
          <MoreHorizontalIcon size={16} />
        </Popover.Trigger>
      </Hint>
      </span>
      <Popover.Portal>
        <Popover.Positioner side="bottom" align="end" sideOffset={8} collisionPadding={8} className={styles.positioner}>
          <Popover.Popup className={`${styles.popover} ${styles.menu} ${styles.moreMenu}`} role="menu" aria-label={t('toolbar.more')} data-composer-more={view}>
            { }
            <div className={styles.moreList} data-composer-more-list>
            {view === 'main' ? (
              <>
                {phoneTools ? <>
                  <MoreItem icon={Gif01Icon} label={t('toolbar.gif')} disabledHint={phoneTools.gifBlockedHint} onSelect={close(phoneTools.onGif)} />
                  <MoreItem icon={SmileIcon} label={t('toolbar.emoji')} onSelect={close(phoneTools.onEmoji)} />
                </> : null}
                <MoreItem icon={BarChartIcon} label={t('more.addPoll')} disabledHint={pollBlockedHint} onSelect={close(onAddPoll)} />
                <MoreItem icon={Flag01Icon} label={t('more.disclosures')} onSelect={close(onDisclosures)} />
                <MoreItem icon={HashtagIcon} label={t('more.numbering')} onSelect={() => setView('numbering')} />
                <MoreItem
                  icon={detection.status === 'running' ? SpinningIcon : ScanSearchIcon}
                  label={detectionLabel}
                  hint={t('more.aiDetectionHint')}
                  busy={detection.status === 'running'}
                  onSelect={() => void composer.runAiDetection(partId)}
                />
                {detection.status === 'done' && detection.reasons.length > 0 ? (
                  <div className={styles.aiReasons} role="group" aria-label={detectionLabel} data-composer-ai-reasons>
                    <ul className={styles.aiReasonList}>
                      {detection.reasons.map((reason) => (
                        <li key={`${reason.start}:${reason.text}`} className={styles.aiReason}>
                          <span>{reason.text}</span>
                          <TruncatedText text={partText.slice(reason.start, reason.end)} className={styles.aiReasonQuote}>{partText.slice(reason.start, reason.end)}</TruncatedText>
                        </li>
                      ))}
                    </ul>
                    <div className={styles.aiReasonAction}>
                      <MoreItem
                        icon={MagicWand01Icon}
                        label={t('more.aiFixTells')}
                        onSelect={close(() => onFixTells(fixTellsInstruction(detection.reasons)))}
                      />
                    </div>
                  </div>
                ) : null}
                <MoreItem
                  icon={foldVisible ? ViewOffIcon : ViewIcon}
                  label={foldVisible ? t('more.hideFold') : t('more.showFold')}
                  onSelect={close(onToggleFold)}
                />
              </>
            ) : (
              <>
                <MoreItem icon={ArrowLeft01Icon} label={t('more.back')} onSelect={() => setView('main')} />
                <AiMenuHeading>{t('more.numbering')}</AiMenuHeading>
                <MoreItem
                  icon={HashtagIcon}
                  label={t('more.autoNumber')}
                  description={t('more.autoNumberBody')}
                  trailing={<Switch hideLabel checked={options.autoNumber} label={t('more.autoNumber')} onChange={(autoNumber) => setOption({ autoNumber })} />}
                  onSelect={() => setOption({ autoNumber: !options.autoNumber })}
                />
                <MoreItem
                  icon={Link01Icon}
                  label={t('more.finisher')}
                  description={t('more.finisherBody')}
                  trailing={<Switch hideLabel checked={options.finisher} label={t('more.finisher')} onChange={(finisher) => setOption({ finisher })} />}
                  onSelect={() => setOption({ finisher: !options.finisher })}
                />
              </>
            )}
            </div>
          </Popover.Popup>
        </Popover.Positioner>
      </Popover.Portal>
    </Popover.Root>
  );
}
