'use client';

import { createContext, useContext } from 'react';

/**
 * CHANGE 90: the composer header hosts the active list's shared selection toolbar (EntrySelectionToolbar).
 * The list keeps its selection state and renders the toolbar into `element` (a portal in the header row), and
 * reports `setSelecting`, so the header hides its Edit queue button while the toolbar is in select mode.
 */
export interface ComposerListSlot {
  element: HTMLElement | null;
  setSelecting(selecting: boolean): void;
}

export const ComposerListSlotContext = createContext<ComposerListSlot | null>(null);

export const useComposerListSlot = () => useContext(ComposerListSlotContext);
