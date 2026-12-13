'use client';

import { useId, type ReactNode } from 'react';
import { CircleAlert, SquarePen } from 'lucide-react';
import { SegmentedToggle } from '@/components/ui/segmented-toggle';
import { TruncatedText } from '@/components/ui/truncated-text';
import styles from './suggested-draft-block.module.css';

export type SuggestedDraftVariant = {
  key: string;
  label: string;
  /** Accessible tab name (label plus its preparation state). */
  ariaLabel: string;
  failed: boolean;
  /** The tab panel body: draft text, its skeleton or nothing. */
  body: ReactNode;
};



export function SuggestedDraftBlock({ label, tabsLabel, variants, selected, onSelect, editLabel, editDisabled, editBusy, onEdit, failedLabel }: {
  label: string; tabsLabel: string; variants: SuggestedDraftVariant[]; selected: number; onSelect(index: number): void;
  editLabel: string; editDisabled: boolean; editBusy: boolean; onEdit(): void;
  /** The accessible text of a failed draft option (the visible mark is the error icon). */
  failedLabel: string;
}) {
  const id = useId();
  return <div className={styles.block} data-suggested-draft>
    <div className={styles.head}>
      <TruncatedText as="div" text={label} className={styles.label}>{label}</TruncatedText>
      <SegmentedToggle
        className={styles.tabs}
        ariaLabel={tabsLabel}
        size="M"
        value={variants[selected]?.key ?? ''}
        onChange={(key) => onSelect(variants.findIndex(variant => variant.key === key))}
        options={variants.map((variant, index) => ({
          value: variant.key,
          label: <>{variant.label}{variant.failed ? <><CircleAlert className={styles.failedIcon} size={13} aria-hidden="true" /><span className="visually-hidden">{failedLabel}</span></> : null}</>,
          ariaLabel: variant.ariaLabel,
          id: `${id}-tab-${index}`,
          controls: `${id}-panel-${index}`,
          failed: variant.failed,
        }))}
      />
    </div>
    {variants.map((variant, index) => <div key={variant.key} id={`${id}-panel-${index}`} role="tabpanel" aria-labelledby={`${id}-tab-${index}`} hidden={selected !== index} tabIndex={0} className={styles.panel}>
      {variant.body}
    </div>)}
    <div className={styles.actions}>
      <button type="button" className={styles.edit} disabled={editDisabled} aria-busy={editBusy || undefined} onClick={onEdit}>
        <span className={styles.editShine} aria-hidden /><span className={styles.editOverlay} aria-hidden /><span className={styles.editLabel}>{editLabel}<SquarePen size={14} aria-hidden /></span>
      </button>
    </div>
  </div>;
}
