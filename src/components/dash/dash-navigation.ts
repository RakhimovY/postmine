'use client';

import { createContext, useContext, type RefObject } from 'react';
import type { AccountPane, DashSourceSection, DashTab, InitialNavigation } from '@/lib/dashboard/initial-navigation';
import type { HomeAddress } from './home/use-home';
import type { DashColdSourceDecision, DashNavItem } from './dash-app-shell';

/**
 * The dashboard shell's navigation context. Lives apart from dash-app-shell so bundles that only need the
 * hooks (the extension's Context link, via open-products-context) never load the shell and its website-only imports.
 */
export const DashNavigationContext = createContext<{
  tab: DashTab;
  selectTab: (tab: DashTab) => void;
  sourceSection: DashSourceSection;
  selectSourceSection: (section: DashSourceSection) => void;
  sourceSelectionRevision: number;
  accountPane: AccountPane;
  selectAccountPane: (pane: AccountPane) => void;
  coldSourceDecision: RefObject<DashColdSourceDecision>;
   
  initialAddress: InitialNavigation;
  /** The live address names Home (read at the moment of use, never the committed tree); stable for the shell's lifetime. */
  homeAddress: HomeAddress;
  activeNavItem: DashNavItem | null;
  selectNavItem: (item: DashNavItem) => void;
  userEmail: string;
  profileName: string;
  profileHandle?: string;
  mobileProfile: {
    avatarUrl: string | null;
    initials: string;
    planStatusLabel: string;
    /** The connected X account's blue check: own Home cards show it after the name like the mock. */
    verified: boolean;
    creditPercent: number | null;
  };
} | null>(null);

export function useDashNavigation() {
  const value = useContext(DashNavigationContext);
  if (!value) throw new Error('useDashNavigation must be used inside DashAppShell');
  return value;
}

export function useOptionalDashNavigation() {
  return useContext(DashNavigationContext);
}
