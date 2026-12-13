import type { HomeAddress } from '../../../src/components/dash/home/use-home';

/**
 * The panel's live Home address (the website's homeAddress, for the panel): Home is the address while the Home tab is the
 * selected one. Leaving Home cancels that Home session's work, as on the website.
 */
let selected = 'composer';
const listeners = new Set<() => void>();

export const panelHomeAddress: HomeAddress = {
  isHome: () => selected === 'home',
  subscribe: (listener) => {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  },
};

/** Called on every panel tab selection (a click or a restore); listeners hear each selection, as the website hears each Home click. */
export function selectPanelAddress(tab: string): void {
  selected = tab;
  for (const listener of [...listeners]) listener();
}
