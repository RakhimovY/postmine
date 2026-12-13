import { notify } from '../../../src/lib/toast';
import { config } from '../protocol';
import type { ComposerHostNavigation } from '../../../src/components/dash/composer/composer-surface';
import type { DashNavItem } from '../../../src/components/dash/dash-app-shell';
import { sitePaths } from './site-paths';

/** The panel's route owner: the dash shell registers how a route switches a tab. Without one, a route opens on the website. */
let navigate: ((href: string) => void) | null = null;

/** Leaves the panel for a URL in a new browser tab (the website, a provider checkout or portal). */
export function openExternal(url: string): void {
  void chrome.tabs.create({ url }).catch(() => {
    notify({ type: 'error', title: "PostMine couldn't open the page. Try again." });
  });
}

export function openWebsite(href: string): void {
  openExternal(config.websiteOrigin + href);
}

export function setPanelNavigate(next: ((href: string) => void) | null): void {
  navigate = next;
}

/** The composer's host navigation: Post Studio (a panel tab) switches the panel, so "Create more" stays in it; any other destination opens its website page. */
export function composerHostNavigation(navigateTo: (item: DashNavItem) => void): ComposerHostNavigation {
  return (destination) => {
    if (destination === 'postStudio') navigateTo('postStudio');
    else openWebsite(sitePaths[destination]);
  };
}

export function panelNavigate(href: string): void {
  if (navigate) navigate(href);
  else openWebsite(href);
}
