'use client';

import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';
import styles from './composer.module.css';
import { Trash2, X } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { notify } from '@/lib/toast';
import type { ComposerEntry } from './composer-client';

/**
 * One selection/delete lane for canonical Composer entries, wherever their list is mounted. `visible` is what the reader
 * sees right now (the calendar range or the list page); "All" selects only those, never off-screen entries. Defaults to
 * `entries`.
 */
export function useEntrySelection({ entries, visible = entries, scope, deleteEntry, onDeleted }: {
  entries: readonly ComposerEntry[];
  visible?: readonly ComposerEntry[];
  scope: string;
  deleteEntry(entry: ComposerEntry): Promise<boolean>;
  onDeleted?(): Promise<void> | void;
}): EntrySelection {
  const t = useTranslations('dashboard.composer');
  const [selecting, setSelecting] = useState(false);
  const [selected, setSelected] = useState<ReadonlySet<string>>(() => new Set());
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const chosen = useMemo(() => entries.filter(entry => selected.has(entry.id)), [entries, selected]);
  const cancel = useCallback(() => { setSelecting(false); setSelected(new Set()); setConfirming(false); }, []);
  const [selectionScope, setSelectionScope] = useState(scope);
  if (selectionScope !== scope) {
    setSelectionScope(scope);
    cancel();
  }
  useEffect(() => {
    if (!selecting) return;
    const escape = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !event.defaultPrevented && !busy) cancel();
    };
    document.addEventListener('keydown', escape);
    return () => document.removeEventListener('keydown', escape);
  }, [busy, cancel, selecting]);
  const toggle = (id: string) => {
    setConfirming(false);
    setSelected(current => { const next = new Set(current); if (next.has(id)) next.delete(id); else next.add(id); return next; });
  };
  const allSelected = visible.length > 0 && visible.every(entry => selected.has(entry.id));
  const toggleAll = () => {
    setConfirming(false);
    setSelected(allSelected ? new Set() : new Set([...selected, ...visible.map(entry => entry.id)]));
  };
  const remove = async () => {
    if (busy || chosen.length === 0) return;
    if (!confirming) { setConfirming(true); return; }
    setBusy(true);
    try {
      const refused = new Set<string>();
      for (const entry of chosen) if (!await deleteEntry(entry)) refused.add(entry.id);
      if (refused.size < chosen.length) notify({ type: 'success', title: t('toast.deleted') });
      setSelected(refused);
      setConfirming(false);
      if (refused.size === 0) setSelecting(false);
      await onDeleted?.();
    } finally { setBusy(false); }
  };
  return { selecting, selected, chosen, confirming, busy, allSelected, start: () => setSelecting(true), cancel, toggle, toggleAll, remove };
}

export interface EntrySelection {
  selecting: boolean;
  selected: ReadonlySet<string>;
  chosen: readonly ComposerEntry[];
  confirming: boolean;
  busy: boolean;
  allSelected: boolean;
  start(): void;
  cancel(): void;
  toggle(id: string): void;
  toggleAll(): void;
  remove(): Promise<void>;
}

/**
 * CHANGE 79: the ONE selection toolbar on every list (Queue and the composer lists): "N selected", All/None, the X to
 * leave select mode, optional actions (Reschedule on Scheduled), then the red trash icon, which asks once more before it
 * deletes. Before select mode it is a single Select control.
 */
export function EntrySelectionToolbar({ selection, labels, disabled, className, countClassName, children }: {
  selection: EntrySelection;
  labels: { select: string; selected: string; all: string; none: string; cancel: string; delete: string; confirm: string; deleteAria: string };
  disabled?: boolean;
  className?: string;
  countClassName?: string;
  children?: ReactNode;
}) {
  return <div className={className}>
    {selection.selecting ? <>
      <span className={cn(styles.selectedCount, countClassName)} data-composer-selected-count="">{labels.selected}</span>
      <Button variant="ghost" size="S" disabled={selection.busy} onClick={selection.toggleAll}>{selection.allSelected ? labels.none : labels.all}</Button>
      <Button variant="icon" size="S" aria-label={labels.cancel} disabled={selection.busy} onClick={selection.cancel}><X size={16} aria-hidden="true" /></Button>
      {children}
      <Button variant="danger" size="S" disabled={selection.chosen.length === 0 || selection.busy}
        aria-busy={selection.busy || undefined} aria-label={labels.deleteAria} onClick={() => void selection.remove()} data-composer-bulk-delete="">
        <Trash2 size={14} aria-hidden="true" />{selection.confirming ? labels.confirm : ''}({selection.chosen.length})
      </Button>
    </> : disabled ? null : <Button variant="secondary" size="S" onClick={selection.start} data-composer-select="">{labels.select}</Button>}
  </div>;
}
