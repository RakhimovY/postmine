'use client';

import { isSelfHostOriginPair } from '@/lib/csp';
import { Ellipsis } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { X_LIMIT_FREE, X_LIMIT_PREMIUM } from '@/lib/platforms/types';
import { Button } from '@/components/ui/button';
import { createPortal, flushSync } from 'react-dom';
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useLayoutEffect,
  useState,
  useSyncExternalStore,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactElement,
  type ReactNode,
} from 'react';
import { TypewriterGlyph } from '@/components/ui/composer-icons';
import { Link } from '@/i18n/navigation';
import { BrandMark } from '@/components/brand/logo';
import { Hint } from '@/components/ui/tooltip';
import { PanelToggleIcon } from '@/components/ui/panel-toggle-icon';
import { type ActionMenuEntry } from '@/components/ui/dropdown-menu';
import { track } from '@/lib/analytics';
import { useDailyEnsure } from './post-studio/daily-ensure';
import { AirdropIcon } from '@/components/ui/airdrop-icon';
import { Home03Icon } from '@/components/ui/home03-icon';
import { QuillWrite01Icon } from '@/components/ui/quill-write-01-icon';
import { Appointment01Icon } from '@/components/ui/appointment-01-icon';
import { RssIcon } from '@/components/ui/rss-icon';
import { AtIcon } from '@/components/ui/at-icon';
import { ReplyIcon } from '@/components/ui/reply-icon';
import { BrainIcon } from '@/components/ui/brain-icon';
import { Link01Icon } from '@/components/ui/link-01-icon';
import { UpgradeEntry } from '@/components/ui/upgrade-entry';
import { Coins01Icon } from '@/components/ui/coins-01-icon';
import { useDashModals } from './dash-modals';
import { useOptionalAiCreditUsage } from './ai-credit-usage';
import { ProfileAvatar } from './account/profile-avatar';
import { ProfileMenu } from './account/profile-menu';
import { clearRepliedMarks } from './engage/replied-marks';
import { CreditBalancePopover } from './credit-balance-popover';
import { useBillingDisplay } from '@/components/billing/use-billing-display';
import { lowCreditLevel } from '@/components/billing/billing-state';
import { ComposerColumn, ComposerProvider, useComposerSurface } from './composer/composer-surface';
import { ChatPanel } from './chat/chat-panel';
import { ChatSidebarLauncher, ChatTabbarLauncher } from './chat/chat-launchers';
import type { ComposerIdentity } from './composer/composer-part';
import headerStyles from './dash-page-header.module.css';
import { DashPageScrollerContext } from './dash-page-scroller';
import { MOBILE_QUERY, useIsPhone } from '@/components/ui/modal';
import { TruncatedText } from '@/components/ui/truncated-text';
import { DashPageMore, DashPageOverflowContext, useToolbarOverflow } from './dash-page-actions';
import { useSearchParams } from 'next/navigation';
import { DASH_READ_VIEWS, resolveInitialNavigation, type AccountPane, type DashReadView, type DashSourceSection, type DashTab, type InitialNavigation } from '@/lib/dashboard/initial-navigation';
import type { HomeAddress } from './home/use-home';
import { AnalyticsHeaderEndPlaceholder } from './x-analytics/analytics-header-end-placeholder';
import { DashNavigationContext } from './dash-navigation';
export { useDashNavigation, useOptionalDashNavigation } from './dash-navigation';
export { DashPageAction, DashPageMenu } from './dash-page-actions';

export type { AccountPane, DashSourceSection, DashTab } from '@/lib/dashboard/initial-navigation';
const RAIL_STORAGE_KEY = 'pm.dash.rail';
const ACCOUNT_PANE_PARAM = 'pane';
const POSTS_ONLY_PARAMS = ['direction', 'post', 'conversation', 'calendar', 'date', 'section'] as const;

type DashSourceAddress = {
  readonly section: DashSourceSection | null;
  readonly invalid: boolean;
};
export type DashColdSourceDecision =
  | { readonly alreadyCaptured: false }
  | ({ readonly alreadyCaptured: true; readonly adoptedRevision?: number } & DashSourceAddress);

/** Capture before any restore owns expectedUrl; traversal callers adopt INVALID only. The resolver owns the reading. */
export function captureDashSourceAddress(): DashSourceAddress {
  const url = new URL(window.location.href);
  const { addressedSection, invalidSection } = resolveInitialNavigation(url.searchParams);
  if (invalidSection) {
    url.searchParams.delete('section');
    window.history.replaceState(window.history.state, '', url);
  }
  return { section: addressedSection, invalid: invalidSection };
}



const isReadView = (tab: DashTab): tab is DashReadView => (DASH_READ_VIEWS as readonly DashTab[]).includes(tab);

function addressedReadView(): DashReadView | null {
  return resolveInitialNavigation(new URLSearchParams(window.location.search)).readView;
}

function addressedAccountPane(): AccountPane {
  return resolveInitialNavigation(new URLSearchParams(window.location.search)).accountPane;
}

 
function addressSourceSection(section: DashSourceSection) {
  const url = new URL(window.location.href);
  if (section === 'replies') url.searchParams.set('section', section);
  else url.searchParams.delete('section');
  if (url.href !== window.location.href) window.history.replaceState(window.history.state, '', url);
}

function setAccountPaneParam(url: URL, pane: AccountPane) {
  if (pane === 'general') url.searchParams.delete(ACCOUNT_PANE_PARAM);
  else url.searchParams.set(ACCOUNT_PANE_PARAM, pane);
}

function addressReadView(next: DashTab, accountPane: AccountPane = 'general') {
  const url = new URL(window.location.href);
  const current = addressedReadView();
  if (isReadView(next)) {
    const pane = next === 'profile' ? accountPane : 'general';
    if (current === next) {
      // A pane change inside Account is the same destination: it replaces the entry instead of pushing one.
      if (next !== 'profile' || addressedAccountPane() === pane) return;
      setAccountPaneParam(url, pane);
      window.history.replaceState(window.history.state, '', url);
      return;
    }
    url.searchParams.set('view', next);
    for (const key of POSTS_ONLY_PARAMS) url.searchParams.delete(key);
    if (next !== 'analytics') url.searchParams.delete('period');
    setAccountPaneParam(url, pane);
    window.history.pushState(window.history.state, '', url);
    return;
  }
  if (current === null) return;
  url.searchParams.delete('view');
  url.searchParams.delete('feed');
  url.searchParams.delete('period');
  setAccountPaneParam(url, 'general');
  // Leaving Analytics or Plans keeps their entry so browser Back restores them.
  if (current === 'analytics' || current === 'plans') window.history.pushState(window.history.state, '', url);
  else window.history.replaceState(window.history.state, '', url);
}

type DashNavigationSnapshot = Readonly<{
  tab: DashTab;
  sourceSection: DashSourceSection;
  sourceSelectionRevision: number;
  accountPane: AccountPane;
}>;

/**
 * Per-shell address owner. The seed is the resolver's result for the request's search params: the server snapshot and the
 * first client snapshot are the same object, so hydration sees no change and the first paint is the addressed page.
 */
function createDashNavigationState(seed: InitialNavigation) {
  const local = isSelfHostOriginPair();
  const initial: DashNavigationSnapshot = {
    tab: local && seed.tab === 'plans' ? 'profile' : seed.tab,
    sourceSection: seed.sourceSection, sourceSelectionRevision: 0,
    accountPane: local && seed.accountPane === 'billing' ? 'general' : seed.accountPane,
  };
  let snapshot = initial;
  const listeners = new Set<() => void>();
  const publish = (next: DashNavigationSnapshot) => {
    snapshot = next;
    for (const listener of listeners) listener();
  };
  return {
    getSnapshot: () => snapshot,
    getServerSnapshot: () => initial,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    selectTab(tab: DashTab) {
      if (local && tab === 'plans') tab = 'profile';
      if (snapshot.tab === tab) return;
      // Leaving Account resets its pane, so the next visit to Account starts on General.
      publish({ ...snapshot, tab, accountPane: tab === 'profile' ? snapshot.accountPane : 'general' });
    },
    selectAccountPane(accountPane: AccountPane) {
      if (local && accountPane === 'billing') accountPane = 'general';
      if (snapshot.accountPane !== accountPane) publish({ ...snapshot, accountPane });
    },
    selectSourceSection(sourceSection: DashSourceSection) {
      publish({
        tab: 'posts', sourceSection, accountPane: 'general',
        sourceSelectionRevision: snapshot.sourceSelectionRevision + 1,
      });
    },
  };
}



export type DashNavItem = 'home' | 'queue' | 'analytics' | 'feeds' | 'mentions' | 'myReplies' | 'context' | 'postStudio';
export type DashNavGroup = 'engage' | 'create' | 'settings';

type DashNavTarget = { tab: 'website' | 'feeds' | 'analytics' | 'myReplies' | 'postStudio' } | { tab: 'posts'; section: DashSourceSection };

/** Each navigation item addresses its own surface. */
export const DASH_NAV_TARGETS: Record<DashNavItem, DashNavTarget> = {
  home: { tab: 'posts', section: 'bookmarks' },
  queue: { tab: 'posts', section: 'calendar' },
  analytics: { tab: 'analytics' },
  feeds: { tab: 'feeds' },
  mentions: { tab: 'posts', section: 'replies' },
  myReplies: { tab: 'myReplies' },
  context: { tab: 'website' },
  postStudio: { tab: 'postStudio' },
};

/** Approved order: Home / Queue / Analytics, then ENGAGE / CREATE / SETTINGS. */
type DashNavGroupEntry = { group: DashNavGroup | null; items: readonly DashNavItem[] };
export const DASH_NAV_GROUPS: readonly DashNavGroupEntry[] = [
  { group: null, items: ['home', 'queue', 'analytics'] },
  { group: 'engage', items: ['feeds', 'mentions', 'myReplies'] },
  { group: 'create', items: ['postStudio'] },
  { group: 'settings', items: ['context'] },
];

/** My profile belongs to the account menu, not to the navigation. */
export function activeDashNavItem(tab: DashTab, section: DashSourceSection): DashNavItem | null {
  if (tab === 'website') return 'context';
  if (tab === 'feeds') return 'feeds';
  if (tab === 'analytics') return 'analytics';
  if (tab === 'myReplies') return 'myReplies';
  if (tab === 'postStudio') return 'postStudio';
  if (tab === 'profile' || tab === 'plans') return null;
  switch (section) {
    case 'bookmarks': return 'home';
    case 'replies': return 'mentions';
    case 'calendar': return 'queue';
  }
}

export interface ProfileRowLabels {
  signOut: string;
  close: string;
}

export interface DashNavLabels {
  items: Record<DashNavItem, string>;
  groups: Record<DashNavGroup, string>;
  createPost: string;
  upgrade: string;
  more: string;
  accountMenu: string;
  accountSettings: string;
  logOut: string;
  howCreditsWork: string;
}

 
const subscribeMobileNavigation = (notify: () => void) => {
  const query = window.matchMedia(MOBILE_QUERY);
  query.addEventListener('change', notify);
  return () => query.removeEventListener('change', notify);
};
const readMobileNavigation = () => window.matchMedia(MOBILE_QUERY).matches;
const readServerNavigation = () => false;

/* ---------- reference glyphs (iconsax linear set, 24px grid) ---------- */

function Glyph({ size = 18, children }: { size?: number; children: ReactNode }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.5}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className="dash-glyph"
    >
      {children}
    </svg>
  );
}

const NAV_GLYPHS: Record<DashNavItem, (size?: number) => ReactElement> = {
  home: (size) => <Home03Icon size={size} className="dash-glyph" />,
  queue: (size) => <Appointment01Icon size={size} className="dash-glyph" />,
  analytics: (size) => <AirdropIcon size={size} className="dash-glyph" />,
  feeds: (size) => <RssIcon size={size} className="dash-glyph" />,
  mentions: (size) => <AtIcon size={size} className="dash-glyph" />,
  myReplies: (size) => <ReplyIcon size={size} className="dash-glyph" />,
  context: (size) => <BrainIcon size={size} className="dash-glyph" />,
  postStudio: (size) => <QuillWrite01Icon size={size} className="dash-glyph" />,
};

const RailGlyph = () => <PanelToggleIcon side="left" size={20} />;
/** The credits-row coin: Hugeicons Coins01 (stroke), 14px as the filled coin was. */
const CoinGlyph = () => <Coins01Icon size={14} className="dash-glyph" />;
const ChevronUpGlyph = () => (
  <Glyph size={16}><path d="M19.92 15.05 13.4 8.53c-.77-.77-2.03-.77-2.8 0l-6.52 6.52" /></Glyph>
);

/* ---------- shared page template ---------- */



export function DashPage({
  title,
  subtitle,
  headerEndPlaceholder,
  children,
  engage,
  toolbarTabs,
  keepHeader = false,
}: {
  /** null = no page header. */
  title: string | null;
  subtitle?: string;
  /** Server-rendered first paint of the header-end controls a page portals in (DashPageSlot headerEnd); removed once the slot target exists. */
  headerEndPlaceholder?: ReactNode;
  children: ReactNode;
  engage?: boolean;
  /** The page puts a tab row in the toolbar's start slot (decided by the shell render that also mounts the row). */
  toolbarTabs?: boolean;
  /** A title-less page keeps its header row, so the header-end slot exists (the extension panel shell). The website's null title stays header-less. */
  keepHeader?: boolean;
}) {
  // Slots are DOM nodes, so a page's controls keep their own state and handlers in the page.
  const [info, setInfo] = useState<HTMLElement | null>(null);
  const [toolbar, setToolbar] = useState<HTMLElement | null>(null);
  const [toolbarEnd, setToolbarEnd] = useState<HTMLElement | null>(null);
  const [headerEnd, setHeaderEnd] = useState<HTMLElement | null>(null);
  const [scroller, setScroller] = useState<HTMLElement | null>(null);
  const [toolbarRow, setToolbarRow] = useState<HTMLElement | null>(null);
  const slots = useMemo(() => ({ info, toolbar, toolbarEnd, headerEnd }), [info, toolbar, toolbarEnd, headerEnd]);
  // Compact: on phone, or when the desktop row cannot hold its content (measured in dash-page-actions).
  const phone = useIsPhone();
  const overflowing = useToolbarOverflow(toolbarRow, phone);
  const compact = phone || overflowing;
  // Overflow entries of the shared ⋯ menu, registered by DashPageAction / DashPageMenu while the header is compact.
  const [overflow, setOverflow] = useState<Map<string, ActionMenuEntry[]>>(() => new Map());
  const register = useCallback((owner: string, entries: ActionMenuEntry[]) => setOverflow((prev) => new Map(prev).set(owner, entries)), []);
  const unregister = useCallback((owner: string) => setOverflow((prev) => {
    if (!prev.has(owner)) return prev;
    const next = new Map(prev);
    next.delete(owner);
    return next;
  }), []);
  const overflowValue = useMemo(() => ({ compact, register, unregister }), [compact, register, unregister]);
  const moreEntries = compact ? [...overflow.values()].flat() : [];
  return (
    <DashPageOverflowContext.Provider value={overflowValue}>
    <DashPageSlots.Provider value={slots}>
      <DashPageScrollerContext.Provider value={scroller}>
        <div ref={setScroller} className="dash-page" data-dash-page data-engage-layout={engage || undefined}>
          <div className="dash-page-body">
            {title || keepHeader ? (
              <header className={headerStyles.header} data-dash-page-top>
                <div className={headerStyles.head}>
                  <div className={headerStyles.titleRow}>
                    {title ? <h1 className={`dash-page-title ${headerStyles.title}`}>{title}</h1> : null}
                    <span ref={setInfo} className={headerStyles.info} data-dash-page-info />
                  </div>
                  {subtitle ? <TruncatedText as="p" text={subtitle} lines={2} className={headerStyles.subtitle} data-dash-page-subtitle>{subtitle}</TruncatedText> : null}
                </div>
                {/* A1: page-level actions at the right end of the title block (centred on title and subtitle); on a narrow screen they wrap under the subtitle. */}
                <div ref={setHeaderEnd} className={headerStyles.headerEnd} data-dash-page-header-end>{headerEnd ? null : headerEndPlaceholder}</div>
              </header>
            ) : null}
            {/* The one toolbar row under the subtitle: the only sticky element of the page flow, with a start (left) and an
                end (right) area. Empty and hidden when a page has no controls. */}
            <div ref={setToolbarRow} className={headerStyles.toolbar} data-compact={compact || undefined} data-toolbar-tabs={toolbarTabs || undefined}>
              <div ref={setToolbar} className={headerStyles.toolbarStart} data-dash-page-toolbar />
              <div ref={setToolbarEnd} className={headerStyles.toolbarEnd} data-dash-page-toolbar-end>
                {moreEntries.length > 0 ? <DashPageMore entries={moreEntries} /> : null}
              </div>
            </div>
            {children}
          </div>
        </div>
      </DashPageScrollerContext.Provider>
    </DashPageSlots.Provider>
    </DashPageOverflowContext.Provider>
  );
}

type DashPageSlotName = 'info' | 'toolbar' | 'toolbarEnd' | 'headerEnd';
const DashPageSlots = createContext<Record<DashPageSlotName, HTMLElement | null>>({ info: null, toolbar: null, toolbarEnd: null, headerEnd: null });

/**
 * A section can stay mounted behind another page (the posts workspace under Context or Account, Mentions under Home or
 * Queue). Only a section whose page is visible may fill the shared header, so ownership is nested: an owner inside an
 * owner that does not own the header gets no slots either.
 */
const DashPageSlotsEnabled = createContext(true);
export function DashPageSlotsOwner({ owns, children }: { owns: boolean; children: ReactNode }) {
  const parentOwns = useContext(DashPageSlotsEnabled);
  return <DashPageSlotsEnabled.Provider value={parentOwns && owns}>{children}</DashPageSlotsEnabled.Provider>;
}

/** Renders page-owned controls into the shared DashPage: `info` after the title; `toolbar` (start, left) and `toolbarEnd` (end, right) in the one sticky row under the subtitle. Never the title row. */
export function DashPageSlot({ name, children }: { name: DashPageSlotName; children: ReactNode }) {
  const target = useContext(DashPageSlots)[name];
  const enabled = useContext(DashPageSlotsEnabled);
  return target && enabled ? createPortal(children, target) : null;
}

/* ---------- sidebar pieces ---------- */

/** The identity the credits popover and the account menu repeat at their head. */
interface ShellIdentity {
  displayName: string;
  handle: string;
  avatarUrl: string | null;
  initials: string;
  planLabel: string;
}

type CreditsRowProps = {
  collapsed: boolean;
  identity: ShellIdentity;
  labels: Pick<DashNavLabels, 'howCreditsWork'>;
  onUpgrade: () => void;
  onHowCreditsWork: () => void;
};

function CreditsRow(props: CreditsRowProps) {
  const credits = useOptionalAiCreditUsage();
  const { billing } = useDashModals();
  const display = useBillingDisplay({ billing, snapshot: credits?.snapshot ?? null });
  if (!credits) return null;
  // The mock credits row sits in a `pb-0.5` wrapper.
  return <div className="dash-credits-wrap"><CreditBalancePopover
    snapshot={credits.snapshot}
    collapsed={props.collapsed}
    identity={props.identity}
    coin={<CoinGlyph />}
    howCreditsWorkLabel={props.labels.howCreditsWork}
    onUpgrade={props.onUpgrade}
    onHowCreditsWork={props.onHowCreditsWork}
    lowCredits={lowCreditLevel(display)}
  /></div>;
}



interface DashAppShellProps {
  children: ReactNode;
  userEmail: string;
  profileName: string;
  profileHandle?: string;
  /** The stable account id: the key the dictation toggles are remembered for. */
  userId?: string;
  initials: string;
  avatarUrl: string | null;
   
  verified?: boolean;
  planStatusLabel: string;
  /** The PRO badge on the profile avatar; null for accounts without paid access. */
  planBadge?: string | null;
  creditPercent?: number | null;
   
  mcpLabel?: string;
  labels: {
    myProfile: string;
    navigation: string;
    openMenu: string;
    closeMenu: string;
    collapseSidebar: string;
    expandSidebar: string;
    nav: DashNavLabels;
    sources?: {
      label: string;
      

      replies?: string;
      calendar: string;
    };
    profile: ProfileRowLabels;
  };
}



export function DashAppShell(props: DashAppShellProps) {
  useDailyEnsure(props.userEmail);
  const { profileName, profileHandle, userId, userEmail, avatarUrl, verified = false, initials: fallbackInitials, labels } = props;
  const initials = profileHandle && profileName
    ? profileName.trim().split(/\s+/, 2).map((word) => Array.from(word)[0] ?? '').join('').toUpperCase() || fallbackInitials
    : fallbackInitials;
  const identity = useMemo<ComposerIdentity>(() => ({
    name: profileName || userEmail.split('@')[0] || labels.myProfile,
    handle: profileHandle ? `@${profileHandle}` : '',
    avatarUrl,
    initials,
    verified,
    userId,
  }), [avatarUrl, initials, labels.myProfile, profileHandle, profileName, userEmail, userId, verified]);
  const search = useSearchParams();
  const [initialNavigation] = useState(() => resolveInitialNavigation(search ?? new URLSearchParams()));
   
  // The chat mounts at its first opening and then keeps its conversation while the Compose view is shown.
  const [chatOpen, setChatOpenState] = useState(false);
  const [chatUsed, setChatUsed] = useState(false);
  const setChatOpen = useCallback((open: boolean) => {
    setChatOpenState(open);
    if (open) setChatUsed(true);
  }, []);
  const hideChat = useCallback(() => setChatOpen(false), [setChatOpen]);
  // The paid predicate (layout: isXPremium on the stored tier) selects the account's X limit for the Composer.
  return <ComposerProvider identity={identity} charLimit={verified ? X_LIMIT_PREMIUM : X_LIMIT_FREE} onOpenComposer={hideChat}>
    <DashAppShellFrame {...props} initials={initials} initialNavigation={initialNavigation} chatOpen={chatOpen} chatUsed={chatUsed} setChatOpen={setChatOpen} />
  </ComposerProvider>;
}

function DashAppShellFrame({
  children,
  chatOpen,
  chatUsed,
  setChatOpen,
  userEmail,
  profileName,
  profileHandle,
  initials,
  avatarUrl,
  verified = false,
  planStatusLabel,
  planBadge = null,
  creditPercent = null,
  mcpLabel,
  labels,
  initialNavigation,
}: DashAppShellProps & { readonly initialNavigation: InitialNavigation; chatOpen: boolean; chatUsed: boolean; setChatOpen: (open: boolean) => void }) {
  const composer = useComposerSurface();
  const [navigationState] = useState(() => createDashNavigationState(initialNavigation));
   
  const [homeAddress] = useState<HomeAddress>(() => ({
    isHome: () => { const snapshot = navigationState.getSnapshot(); return activeDashNavItem(snapshot.tab, snapshot.sourceSection) === 'home'; },
    subscribe: navigationState.subscribe,
  }));
  const { tab, sourceSection, sourceSelectionRevision, accountPane } = useSyncExternalStore(
    navigationState.subscribe, navigationState.getSnapshot, navigationState.getServerSnapshot,
  );
  const mcpActive = tab === 'profile' && accountPane === 'mcp';
  const coldSourceDecision = useRef<DashColdSourceDecision>({ alreadyCaptured: false });
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [railState, setRailState] = useState<'open' | 'collapsed'>('open');
  const [sidebarReady, setSidebarReady] = useState(false);
  const [accountMenuOpen, setAccountMenuOpen] = useState(false);
  const mobileNavigation = useSyncExternalStore(
    subscribeMobileNavigation,
    readMobileNavigation,
    readServerNavigation,
  );
  const moreRef = useRef<HTMLButtonElement>(null);
  const sidebarRef = useRef<HTMLElement>(null);
  /** The phone drawer is a modal layer: entry focus, contained Tab, the rest of the shell inert. */
  const drawerModal = mobileNavigation && drawerOpen;
  const signOutRef = useRef<HTMLFormElement>(null);
  const { openPlans, plansRequest, acknowledgePlansRequest } = useDashModals();
  const credits = useOptionalAiCreditUsage();
  const plansT = useTranslations('dashboard.plansPage');
  const headerT = useTranslations('dashboard.pageHeader');
  const feedsT = useTranslations('dashboard.feeds');
  const mentionsT = useTranslations('dashboard.mentions');
  const myRepliesT = useTranslations('dashboard.myReplies');
  const analyticsT = useTranslations('xAnalytics');
  const accountT = useTranslations('dashboard.account');
  const contextT = useTranslations('dashboard.context');
  const postStudioT = useTranslations('dashboard.postStudio');
  const chatT = useTranslations('chatPanel');
  const composerTabsT = useTranslations('dashboard.composer.tabs');

  useEffect(() => {
    const frame = requestAnimationFrame(() => {
      try {
        const stored = window.localStorage.getItem(RAIL_STORAGE_KEY);
        if (stored === 'open' || stored === 'collapsed') setRailState(stored);
      } catch {
        // Storage can be unavailable in privacy mode; the reference-open default remains usable.
      }
      setSidebarReady(true);
    });
    return () => cancelAnimationFrame(frame);
  }, []);

  const closeDrawer = useCallback((returnFocus = false) => {
    setDrawerOpen(false);
    if (returnFocus) requestAnimationFrame(() => moreRef.current?.focus());
  }, []);

  const selectTab = useCallback((next: DashTab) => {
    navigationState.selectTab(next);
    addressReadView(next, navigationState.getSnapshot().accountPane);
    closeDrawer();
  }, [closeDrawer, navigationState]);

  const selectSourceSection = useCallback((section: DashSourceSection) => {
    navigationState.selectSourceSection(section);
    addressReadView('posts');
    addressSourceSection(section);
    closeDrawer();
  }, [closeDrawer, navigationState]);

  const selectAccountPane = useCallback((pane: AccountPane) => {
    navigationState.selectAccountPane(pane);
    addressReadView('profile', pane);
  }, [navigationState]);

   
  const openAgentAccess = useCallback(() => {
    selectTab('profile');
    selectAccountPane('mcp');
  }, [selectAccountPane, selectTab]);

  const selectNavItem = useCallback((item: DashNavItem) => {
    // A phone navigation leaves the open composer sheet: the page it names is what the user asked for.
    if (mobileNavigation && composer?.open) composer.setOpen(false);
    const target = DASH_NAV_TARGETS[item];
    if (target.tab !== 'posts') {
      selectTab(target.tab);
      return;
    }
    selectSourceSection(target.section);
  }, [composer, mobileNavigation, selectSourceSection, selectTab]);

  /** Cold capture+strip and INVALID traversal run before passive/native Posts restoration. */
  useLayoutEffect(() => {
    if (!coldSourceDecision.current.alreadyCaptured) {
      const decision = captureDashSourceAddress();
      // The seed already holds the addressed section. Only a section that changed between the server render and mount is adopted.
      if (decision.section && navigationState.getSnapshot().sourceSection !== decision.section) {
        navigationState.selectSourceSection(decision.section);
      }
      // The revision the URL section landed at: any later revision is a section the user chose after it.
      coldSourceDecision.current = { alreadyCaptured: true, ...decision, adoptedRevision: navigationState.getSnapshot().sourceSelectionRevision };
    }
    // The address is an external system read once on mount; it must switch before paint (above).
    const addressed = addressedReadView();
    if (addressed) navigationState.selectTab(addressed);
    if (addressed === 'profile') navigationState.selectAccountPane(addressedAccountPane());
    const onPopState = () => {
      const decision = captureDashSourceAddress();
      const view = addressedReadView();
      flushSync(() => {
        if (decision.invalid && decision.section) selectSourceSection(decision.section);
        const current = navigationState.getSnapshot().tab;
        navigationState.selectTab(view ?? (isReadView(current) ? 'posts' : current));
        if (view === 'profile') navigationState.selectAccountPane(addressedAccountPane());
      });
    };
    window.addEventListener('popstate', onPopState, { capture: true });
    return () => window.removeEventListener('popstate', onPopState, { capture: true });
  }, [navigationState, selectSourceSection]);

  

  useLayoutEffect(() => {
    if (!plansRequest?.pending) return;
    acknowledgePlansRequest(plansRequest.revision);
    navigationState.selectTab('plans');
    addressReadView('plans');
  }, [plansRequest, acknowledgePlansRequest, navigationState]);

  const toggleRail = useCallback(() => {
    setRailState((current) => {
      const next = current === 'open' ? 'collapsed' : 'open';
      try {
        window.localStorage.setItem(RAIL_STORAGE_KEY, next);
      } catch {
        // Keep the in-memory state when storage is unavailable.
      }
      return next;
    });
  }, []);

  // dash_tab_viewed fires once per navigation change (select, back/forward, first render): the tab, or on Posts the nav item it owns.
  // It reads the store, not the render closure, so the tab a cold address adopts in a layout effect is the one reported.
  const lastViewedNav = useRef<string | null>(null);
  useEffect(() => {
    const snapshot = navigationState.getSnapshot();
    const nav = activeDashNavItem(snapshot.tab, snapshot.sourceSection);
    const key = `${snapshot.tab}:${nav}`;
    if (key === lastViewedNav.current) return;
    lastViewedNav.current = key;
    if (snapshot.tab !== 'plans') track('dash_tab_viewed', { tab: snapshot.tab, nav: nav ?? undefined });
  }, [navigationState, tab, sourceSection]);

  useEffect(() => {
    document.body.classList.toggle('dash-drawer-lock', drawerOpen);
    return () => document.body.classList.remove('dash-drawer-lock');
  }, [drawerOpen]);

  useEffect(() => {
    if (!drawerModal) return;
    const frame = requestAnimationFrame(() => sidebarRef.current?.focus());
    return () => cancelAnimationFrame(frame);
  }, [drawerModal]);

  const containDrawerFocus = useCallback((event: ReactKeyboardEvent<HTMLElement>) => {
    const container = sidebarRef.current;
    if (!drawerModal || event.key !== 'Tab' || !container) return;
    const focusable = Array.from(
      container.querySelectorAll<HTMLElement>('a[href], button:not([disabled]), [tabindex]:not([tabindex="-1"])'),
    );
    if (focusable.length === 0) return;
    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    const active = document.activeElement;
    if (event.shiftKey && (active === first || active === container)) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && active === last) {
      event.preventDefault();
      first.focus();
    }
  }, [drawerModal]);

  useEffect(() => {
    if (!drawerOpen) return;
    const onKey = (event: KeyboardEvent) => {
       
      // the press that closed IT. This handler is document-level, so honouring that is the only
      // way one Escape cannot dismiss two things at once.
      // The account menu inside the drawer takes its own Escape first.
      if (event.defaultPrevented || accountMenuOpen) return;
      if (event.key === 'Escape') closeDrawer(true);
    };
    // A browser back/forward is a route change too: the drawer never survives one.
    const onRoute = () => closeDrawer();
    document.addEventListener('keydown', onKey);
    window.addEventListener('popstate', onRoute);
    return () => {
      document.removeEventListener('keydown', onKey);
      window.removeEventListener('popstate', onRoute);
    };
  }, [accountMenuOpen, drawerOpen, closeDrawer]);

  useEffect(() => {
    const query = window.matchMedia(MOBILE_QUERY);
    const onChange = (event: MediaQueryListEvent) => {
      if (!event.matches) closeDrawer();
    };
    query.addEventListener('change', onChange);
    return () => query.removeEventListener('change', onChange);
  }, [closeDrawer]);

  const activeNavItem = activeDashNavItem(tab, sourceSection);

   
  const createPost = useCallback(() => {
    // CHANGE 88: while the phone composer is open its bar button is the active item; tapping it again changes nothing.
    if (mobileNavigation && composer?.open && !chatOpen) return;
    void composer?.openComposer();
    closeDrawer();
  }, [chatOpen, closeDrawer, composer, mobileNavigation]);

   
  const openChat = useCallback(() => {
    closeDrawer();
    setChatOpen(true);
  }, [closeDrawer, setChatOpen]);

  const openUpgrade = useCallback(() => {
    closeDrawer();
    openPlans();
  }, [closeDrawer, openPlans]);

  const openCredits = useCallback(() => {
    closeDrawer();
    credits?.openUsage();
  }, [closeDrawer, credits]);

  const navigationContext = useMemo(() => ({
    tab,
    selectTab,
    sourceSection,
    selectSourceSection,
    sourceSelectionRevision,
    accountPane,
    selectAccountPane,
    coldSourceDecision,
    initialAddress: initialNavigation,
    homeAddress,
    activeNavItem,
    selectNavItem,
    userEmail,
    profileName,
    profileHandle,
    mobileProfile: { avatarUrl, initials, planStatusLabel, creditPercent, verified },
  }), [
    homeAddress,
    activeNavItem,
    avatarUrl,
    creditPercent,
    initials,
    planStatusLabel,
    profileName,
    profileHandle,
    verified,
    selectNavItem,
    selectSourceSection,
    selectTab,
    sourceSection,
    sourceSelectionRevision,
    accountPane,
    initialNavigation,
    selectAccountPane,
    tab,
    userEmail,
  ]);

  // The drawer always shows the full sidebar; the icon rail exists only on wider screens.
  const collapsed = !mobileNavigation && railState === 'collapsed';
  const nav = labels.nav;
  const displayName = profileName || userEmail.split('@')[0] || labels.myProfile;
  const handle = profileHandle ? `@${profileHandle}` : userEmail;

  const identity: ShellIdentity = { displayName, handle, avatarUrl, initials, planLabel: planStatusLabel };


  /** The bottom bar lights the open drawer first, else the page. */
  // CHANGE 88: while the phone composer is open, the bar shows the composer button as active and no page tab.
  const composeTabActive = mobileNavigation && (composer?.open ?? false) && !chatOpen;
  const chatTabActive = mobileNavigation && chatOpen;
  const panelActive = composeTabActive || chatTabActive;
  const activeTab = panelActive ? null : drawerOpen ? 'more' : activeNavItem === 'home' || activeNavItem === 'queue' ? activeNavItem : null;
  const engageLayout = tab === 'feeds' || tab === 'myReplies' || activeNavItem === 'mentions';
   
  const pageHeader: { title: string; subtitle?: string; headerEndPlaceholder?: ReactNode } | null = activeNavItem === 'home' ? { title: nav.items.home, subtitle: headerT('homeSubtitle') }
    : tab === 'plans' ? { title: plansT('title'), subtitle: headerT('plansSubtitle') }
    : tab === 'profile' ? { title: accountT('title'), subtitle: headerT('accountSubtitle') }
    : tab === 'website' ? { title: nav.items.context, subtitle: contextT('intro') }
    : tab === 'feeds' ? { title: feedsT('title'), subtitle: feedsT('subtitle') }
    : tab === 'analytics' ? { title: analyticsT('title'), subtitle: headerT('analyticsSubtitle'), headerEndPlaceholder: <AnalyticsHeaderEndPlaceholder /> }
    : tab === 'myReplies' ? { title: myRepliesT('title'), subtitle: myRepliesT('subtitle') }
    : tab === 'postStudio' ? { title: nav.items.postStudio, subtitle: postStudioT('subtitle') }
    : activeNavItem === 'mentions' ? { title: mentionsT('title'), subtitle: mentionsT('subtitle') }
    : activeNavItem === 'queue' ? { title: nav.items.queue, subtitle: headerT('queueSubtitle') }
    : activeNavItem ? { title: nav.items[activeNavItem] } : null;

  /** Home, Queue, Context and More retain navigation; Create floats clear of the phone bar. */
  const renderTabbarItem = (item: 'home' | 'queue') => (
    <Button
      key={item}
      type="button"
      variant={null}
      size={null}
      className="dash-tabbar-item"
      data-tabbar={item}
      data-active={activeTab === item || undefined}
      aria-current={!panelActive && activeNavItem === item ? 'page' : undefined}
      onClick={() => selectNavItem(item)}
    >
      {NAV_GLYPHS[item](20)}
      <span>{nav.items[item]}</span>
    </Button>
  );

  return (
    <DashNavigationContext.Provider value={navigationContext}>
      <div
        className={`dash-shell${collapsed ? ' is-sidebar-collapsed' : ''}${sidebarReady ? ' is-sidebar-ready' : ''}${tab === 'posts' ? ' is-posts-workspace' : ''}`}
        data-nav-item={activeNavItem ?? undefined}
      >
        <button
          type="button"
          className={`dash-sidebar-scrim${drawerOpen ? ' is-open' : ''}`}
          aria-label={labels.closeMenu}
          aria-hidden="true"
          tabIndex={-1}
          onClick={() => closeDrawer(true)}
        />

        <aside
          ref={sidebarRef}
          id="dash-sidebar"
          className={`dash-sidebar${drawerOpen ? ' is-open' : ''}`}
          aria-label={labels.navigation}
          role={drawerModal ? 'dialog' : undefined}
          aria-modal={drawerModal || undefined}
          inert={mobileNavigation && !drawerOpen}
          tabIndex={drawerModal ? -1 : undefined}
          onKeyDown={containDrawerFocus}
        >
          <div className="dash-sidebar-top">
          <div className="dash-sidebar-head">
            <Hint label="PostMine" side="right" disabled={!collapsed}>
              <Link
                href="/"
                className="dash-brand"
                aria-label="PostMine"
                onClick={() => closeDrawer()}
              >
                <BrandMark size={28} />
                <span className="dash-brand-name">PostMine</span>
              </Link>
            </Hint>
            <span className="dash-sidebar-toggle-slot">
            <Hint label={collapsed ? labels.expandSidebar : labels.collapseSidebar} side="right">
              <Button
                type="button"
                variant="tool"
                className="dash-sidebar-toggle"
                aria-label={collapsed ? labels.expandSidebar : labels.collapseSidebar}
                aria-controls="dash-sidebar"
                aria-expanded={!collapsed}
                onClick={toggleRail}
              >
                <RailGlyph />
              </Button>
            </Hint>
            </span>
          </div>
          </div>

          <div className="dash-sidebar-scroll">
            <Hint label={nav.createPost} side="right" disabled={!collapsed}>
              <Button
                type="button"
                variant="cta"
                className="dash-create"
                iconOnly={collapsed}
                aria-label={nav.createPost}
                onClick={createPost}
              >
                <span className="dash-nav-icon"><TypewriterGlyph /></span>
                <span className="dash-nav-label">{nav.createPost}</span>
              </Button>
            </Hint>
            <ChatSidebarLauncher collapsed={collapsed} onOpen={openChat} />

            <nav className="dash-nav" aria-label={labels.sources?.label ?? labels.navigation}>
              {DASH_NAV_GROUPS.map(({ group, items }) => (
                <div key={group ?? 'main'} className="dash-nav-group">
                  {group ? <div role="presentation" className="dash-nav-heading">{nav.groups[group]}</div> : null}
                  {items.map((item) => (
                    <Hint key={item} label={nav.items[item]} side="right" disabled={!collapsed}>
                      <button
                        type="button"
                        className="dash-nav-item"
                        data-nav={item}
                        data-active={activeNavItem === item || undefined}
                        aria-current={activeNavItem === item ? 'page' : undefined}
                        aria-label={nav.items[item]}
                        onClick={() => selectNavItem(item)}
                      >
                        <span className="dash-nav-icon">{NAV_GLYPHS[item]()}</span>
                        <span className="dash-nav-label">{nav.items[item]}</span>
                      </button>
                    </Hint>
                  ))}
                  {group === 'settings' && mcpLabel ? <Hint label={mcpLabel} side="right" disabled={!collapsed}>
                    <Button variant="ghost" className="dash-nav-item" data-nav="mcp"
                      data-active={mcpActive || undefined} aria-current={mcpActive ? 'page' : undefined}
                      aria-label={mcpLabel} onClick={openAgentAccess}>
                      <span className="dash-nav-icon"><Link01Icon size={18} /></span>
                      <span className="dash-nav-label">{mcpLabel}</span>
                    </Button>
                  </Hint> : null}
                </div>
              ))}
            </nav>
          </div>

          <div className="dash-sidebar-foot">
            {!isSelfHostOriginPair() && <>
              <Hint label={nav.upgrade} side="right" disabled={!collapsed}>
                <UpgradeEntry label={nav.upgrade} onClick={openUpgrade} />
              </Hint>
              <CreditsRow collapsed={collapsed} identity={identity} labels={nav} onUpgrade={openUpgrade} onHowCreditsWork={openCredits} />
            </>}
            <ProfileMenu
              displayName={displayName}
              handle={handle}
              avatarUrl={avatarUrl}
              initials={initials}
              labels={{ accountSettings: nav.accountSettings, logOut: nav.logOut }}
              open={accountMenuOpen}
              onOpenChange={setAccountMenuOpen}
              onAccount={() => selectTab('profile')}
              onSettings={() => selectTab('profile')}
              onLogOut={() => { clearRepliedMarks(); signOutRef.current?.requestSubmit(); }}
              className="dash-account-menu"
              trigger={
                <Hint label={displayName} side="right" disabled={!collapsed || accountMenuOpen}>
                  <button
                    type="button"
                    className="dash-profile-card"
                    id="dash-tab-profile"
                    aria-label={`${nav.accountMenu}: ${displayName}`}
                    data-active={tab === 'profile' || undefined}
                  >
                    <span className="dash-profile-avatar">
                      <span className="dash-avatar" aria-hidden="true">
                        <ProfileAvatar key={avatarUrl} avatarUrl={avatarUrl} fallback={initials} className="dash-avatar-image" />
                      </span>
                      {planBadge ? <span className="dash-plan-badge">{planBadge}</span> : null}
                    </span>
                    <span className="dash-profile-id">
                      <span className="dash-profile-name">{displayName}</span>
                      <span className="dash-profile-handle">{handle}</span>
                    </span>
                    <span className="dash-profile-chevron"><ChevronUpGlyph /></span>
                  </button>
                </Hint>
              }
            />
            <form ref={signOutRef} action="/api/auth/sign-out" method="post" hidden />
          </div>

          <span className="dash-drawer-close-slot">
          <Hint label={labels.closeMenu} side="bottom">
            <Button
              type="button"
              variant="tool"
              className="dash-drawer-close"
              aria-label={labels.closeMenu}
              onClick={() => closeDrawer(true)}
            >
              <RailGlyph />
            </Button>
          </Hint>
          </span>
        </aside>

        {
}
        <div className="dash-workspace" inert={drawerModal}>
          <main className="dash-main">
            <DashPage title={pageHeader?.title ?? null} subtitle={pageHeader?.subtitle} headerEndPlaceholder={pageHeader?.headerEndPlaceholder} engage={engageLayout} toolbarTabs={tab === 'profile' || tab === 'website' || activeNavItem === 'queue'}>{children}</DashPage>
          </main>
        </div>
        <ComposerColumn chat={{
          active: chatOpen, label: chatT('chat'), content: chatUsed ? <ChatPanel /> : null,
          onChange: (active) => {
            if (!active) composer?.setOpen(true);
            setChatOpen(active);
          },
          onClose: () => {
            setChatOpen(false);
            composer?.setOpen(false);
          },
        }} />

        { }
        {mobileNavigation ? null : (
          <Hint label={nav.createPost}>
            <Button
              type="button"
              variant="fab"
              className="dash-create-fab"
              data-create-fab
              aria-label={nav.createPost}
              aria-hidden={drawerModal || undefined}
              inert={drawerModal}
              hidden={drawerModal || chatOpen || (composer?.everOpened ?? false)}
              onClick={createPost}
            >
              <TypewriterGlyph />
            </Button>
          </Hint>
        )}

        {
}
        <nav
          className="dash-tabbar"
          aria-label={labels.navigation}
          aria-hidden={drawerModal || undefined}
          inert={drawerModal}
        >
          {(['home', 'queue'] as const).map(renderTabbarItem)}
          <span className="dash-tabbar-slot">
            <ChatTabbarLauncher active={chatTabActive} onOpen={openChat} />
          </span>
          <Button
            type="button"
            variant={null}
            size={null}
            className="dash-tabbar-item"
            data-tabbar="compose"
            data-active={composeTabActive || undefined}
            aria-current={composeTabActive ? 'page' : undefined}
            onClick={createPost}
          >
            <TypewriterGlyph size={20} />
            <span>{composerTabsT('compose')}</span>
          </Button>
          <button
            ref={moreRef}
            type="button"
            className="dash-tabbar-item"
            data-tabbar="more"
            data-active={activeTab === 'more' || undefined}
            aria-controls="dash-sidebar"
            aria-expanded={drawerOpen}
            onClick={() => setDrawerOpen(true)}
          >
            <Ellipsis size={20} aria-hidden="true" />
            <span>{nav.more}</span>
          </button>
        </nav>
      </div>
    </DashNavigationContext.Provider>
  );
}
