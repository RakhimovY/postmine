import { useEffect, useRef, type ComponentType, type ReactNode } from 'react';
import { useTranslations } from 'next-intl';
import { DASH_NAV_TARGETS, DashPage, type DashColdSourceDecision, type DashNavItem } from '../../../src/components/dash/dash-app-shell';
import { DashNavigationContext } from '../../../src/components/dash/dash-navigation';
import { DashModalsProvider, useDashModals } from '../../../src/components/dash/dash-modals';
import { DesktopModalProvider, PhoneLayoutProvider } from '../../../src/components/ui/modal';
import { resolveInitialNavigation, type AccountPane, type DashSourceSection, type DashTab } from '../../../src/lib/dashboard/initial-navigation';
import type { PublicIdentity } from '../protocol';
import { openWebsite, setPanelNavigate } from './panel-navigation';
import { panelHomeAddress } from './home-address';
import type { BillingSnapshot } from '../../../src/components/billing/billing-state';

const NAV_ITEMS = Object.keys(DASH_NAV_TARGETS) as DashNavItem[];
const initialAddress = resolveInitialNavigation(new URLSearchParams());

/** The website address each navigation item opens: its view and, for Posts, the source section the website resolves (Mentions is section=replies). */
export const NAV_PATHS: Record<DashNavItem, string> = {
  home: '/dashboard?view=posts&section=bookmarks',
  queue: '/dashboard?view=calendar',
  analytics: '/dashboard?view=analytics',
  feeds: '/dashboard?view=feeds',
  mentions: '/dashboard?view=posts&section=replies',
  myReplies: '/dashboard?view=myReplies',
  context: '/dashboard?view=website',
  postStudio: '/dashboard?view=postStudio',
};

/** The navigation item an href names: its path, view and section must match; other parameters and the fragment do not count. */
function navItemForHref(href: string): DashNavItem | null {
  const wanted = new URL(href, 'https://panel.invalid');
  return NAV_ITEMS.find((item) => {
    const address = new URL(NAV_PATHS[item], 'https://panel.invalid');
    return wanted.pathname === address.pathname
      && ['view', 'section'].every((key) => wanted.searchParams.get(key) === address.searchParams.get(key));
  }) ?? null;
}

/** Routes an href: one that names a navigation item switches to it; any other href opens on the website, unchanged. */
export function registerPanelRouter(navigateTo: (item: DashNavItem) => void): () => void {
  setPanelNavigate((href) => {
    const item = navItemForHref(href);
    if (item) navigateTo(item);
    else openWebsite(href);
  });
  return () => setPanelNavigate(null);
}

/** The page title and subtitle the website's DashPage shows for a nav item or hidden account page (the same message keys), so the panel tab shows them too. */
function usePanelPageHeader(active: DashNavItem | null, page: PanelPage | undefined): { title: string; subtitle: string } | null {
  const t = useTranslations();
  if (page === 'account' || page === 'billing') return { title: t('dashboard.account.title'), subtitle: t('dashboard.pageHeader.accountSubtitle') };
  if (page === 'pricing') return { title: t('dashboard.plansPage.title'), subtitle: t('dashboard.pageHeader.plansSubtitle') };
  if (active === 'postStudio') return { title: t('dashboard.navigation.postStudio'), subtitle: t('dashboard.postStudio.subtitle') };
  if (active === 'analytics') return { title: t('xAnalytics.title'), subtitle: t('dashboard.pageHeader.analyticsSubtitle') };
  if (active === 'feeds') return { title: t('dashboard.feeds.title'), subtitle: t('dashboard.feeds.subtitle') };
  if (active === 'mentions') return { title: t('dashboard.mentions.title'), subtitle: t('dashboard.mentions.subtitle') };
  if (active === 'context') return { title: t('dashboard.navigation.context'), subtitle: t('dashboard.context.intro') };
  return null;
}

/** The website's Plans request (openPlans, from a credit or plan control) opens the panel's Pricing page; the request is acknowledged once. */
function PlansRequests({ onOpen }: { onOpen: () => void }) {
  const { plansRequest, acknowledgePlansRequest } = useDashModals();
  useEffect(() => {
    if (!plansRequest?.pending) return;
    acknowledgePlansRequest(plansRequest.revision);
    onOpen();
  }, [acknowledgePlansRequest, onOpen, plansRequest]);
  return null;
}

/** Lets a website tab page run in the panel: its navigation context, the billing host, the desktop dialog variant and a DashPage whose header-end slot exists (no sidebar, no bottom bar). */
export type PanelPage = 'account' | 'billing' | 'pricing';
export function PanelDashShell({ identity, active, page, billing, Loading, onNavigate, onOpenPage, children }: {
  identity: PublicIdentity | null;
  active: DashNavItem | null;
  /** The hidden account page this shell hosts (its header); null for a nav-item tab. */
  page?: PanelPage;
  billing?: BillingSnapshot | null;
  /** The page's loading state while the owner's billing read is in flight: it replaces the page body, as the website's server read precedes its page. */
  Loading?: ComponentType;
  onNavigate: (item: DashNavItem) => void;
  onOpenPage?: (page: PanelPage) => void;
  children: ReactNode;
}) {
  const cold = useRef<DashColdSourceDecision>({ alreadyCaptured: false });
  const target = active ? DASH_NAV_TARGETS[active] : null;
  const navigation = {
    tab: (target?.tab ?? 'posts') as DashTab,
    selectTab: (tab: DashTab) => {
      const item = NAV_ITEMS.find((candidate) => DASH_NAV_TARGETS[candidate].tab === tab);
      if (item) onNavigate(item);
      else openWebsite(`/dashboard?view=${tab}`);
    },
    sourceSection: (target?.tab === 'posts' ? target.section : 'bookmarks') as DashSourceSection,
    selectSourceSection: (section: DashSourceSection) => {
      const item = NAV_ITEMS.find((candidate) => {
        const sourceTarget = DASH_NAV_TARGETS[candidate];
        return sourceTarget.tab === 'posts' && sourceTarget.section === section;
      });
      if (item) onNavigate(item);
    },
    sourceSelectionRevision: 0,
    accountPane: 'general' as const,
    selectAccountPane: (pane: AccountPane) => {
      if (pane === 'mcp') return openWebsite('/dashboard?view=profile&pane=mcp');
      if (onOpenPage) onOpenPage(pane === 'billing' ? 'billing' : 'account');
      else openWebsite(`/dashboard?view=profile${pane === 'billing' ? '&pane=billing' : ''}`);
    },
    coldSourceDecision: cold,
    initialAddress,
    homeAddress: panelHomeAddress,
    activeNavItem: active,
    selectNavItem: onNavigate,
    userEmail: '',
    profileName: identity?.name ?? '',
    profileHandle: identity?.handle,
    mobileProfile: {
      avatarUrl: identity?.avatarUrl ?? null,
      initials: (identity?.name ?? '').trim().split(/\s+/).map((word) => word[0] ?? '').slice(0, 2).join(''),
      planStatusLabel: '',
      verified: false,
      creditPercent: null,
    },
  };
  const header = usePanelPageHeader(active, page);
  return <DashNavigationContext.Provider value={navigation}>
    <DashModalsProvider billing={billing ?? null}>
      <PhoneLayoutProvider>
        <DesktopModalProvider>
          <DashPage title={header?.title ?? null} subtitle={header?.subtitle} keepHeader engage={active === 'feeds'}>
            {Loading ? <Loading /> : <>
              <PlansRequests onOpen={() => onOpenPage?.('pricing')} />
              {children}
            </>}
          </DashPage>
        </DesktopModalProvider>
      </PhoneLayoutProvider>
    </DashModalsProvider>
  </DashNavigationContext.Provider>;
}
