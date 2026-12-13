import type { ComponentType, ReactNode } from 'react';
import { ContextPage } from './context-page';
import { HomePage } from './home-tab';
import type { PublicIdentity } from '../protocol';
import { AccountBillingLoading, AccountBillingPage, AccountGeneralLoading, AccountGeneralPage, PricingLoading, PricingPage } from './account-pages';
import { Button } from '../../../src/components/ui/button';
import { Hint } from '../../../src/components/ui/tooltip';
import { TypewriterGlyph } from '../../../src/components/ui/composer-icons';
import { ChatIcon } from '../../../src/components/dash/chat/chat-icon';
import { Home03Icon } from '../../../src/components/ui/home03-icon';
import { QuillWrite01Icon } from '../../../src/components/ui/quill-write-01-icon';
import { AirdropIcon } from '../../../src/components/ui/airdrop-icon';
import { BrainIcon } from '../../../src/components/ui/brain-icon';
import type { DashNavItem } from '../../../src/components/dash/dash-app-shell';
import type { PanelPage } from './dash-shell';
import { PostStudioPage } from '../../../src/components/dash/post-studio/post-studio-page';
import { AnalyticsView } from '../../../src/components/dash/x-analytics/analytics-view';
import { RssIcon } from '../../../src/components/ui/rss-icon';
import { FeedsPage } from './feeds-page';
import { AtIcon } from '../../../src/components/ui/at-icon';
import { MentionsPage } from './mentions-page';

export type PanelTabId = 'composer' | 'chat' | 'home' | 'postStudio' | 'analytics' | 'feeds' | 'mentions' | 'context' | 'account' | 'billing' | 'pricing';

export interface PanelTab {
  id: PanelTabId;
  label: string;
  /** The website navigation item this tab is, or null for the Composer and the hidden pages. */
  nav: DashNavItem | null;
  /** The website page this tab mounts in the panel; a tab without one shows its placeholder. */
  Page?: ComponentType<{ identity: PublicIdentity; active?: boolean }>;
  /** The page while the owner's billing read is in flight: the page's own skeleton, with the tab row kept. */
  Loading?: ComponentType;
  /** The hidden account page this tab is: its website page header (Account for General and Billing, Plans for Pricing). */
  page?: PanelPage;
  /** The icon-row button; a hidden page (no icon) is opened by its id from the avatar menu and is not in the row. */
  Icon?: ComponentType<{ size?: number }>;
}

/** One entry per tab, in row order, then the hidden pages. A later tab (Replies) is one entry here. */
export const PANEL_TABS: readonly PanelTab[] = [
  { id: 'composer', label: 'Composer', nav: null, Icon: TypewriterGlyph },
   
  { id: 'chat', label: 'Chat', nav: null, Icon: ChatIcon },
  { id: 'home', label: 'Home', nav: 'home', Icon: Home03Icon, Page: HomePage },
  { id: 'postStudio', label: 'Post Studio', nav: 'postStudio', Icon: QuillWrite01Icon, Page: PostStudioPage },
  { id: 'analytics', label: 'Analytics', nav: 'analytics', Icon: AirdropIcon, Page: AnalyticsView },
  { id: 'feeds', label: 'Feeds', nav: 'feeds', Icon: RssIcon, Page: FeedsPage },
  { id: 'mentions', label: 'Mentions', nav: 'mentions', Icon: AtIcon, Page: MentionsPage },
  { id: 'context', label: 'Context', nav: 'context', Icon: BrainIcon, Page: ContextPage },
  { id: 'account', label: 'Account', nav: null, page: 'account', Page: AccountGeneralPage, Loading: AccountGeneralLoading },
  { id: 'billing', label: 'Billing', nav: null, page: 'billing', Page: AccountBillingPage, Loading: AccountBillingLoading },
  { id: 'pricing', label: 'Pricing', nav: null, page: 'pricing', Page: PricingPage, Loading: PricingLoading },
];

export const PANEL_TAB_KEY = 'postmine.extension.tab';

/** The top row: the tabs; then Context, the credits pill and the account menu at the right end (tabs and menu show only when signed in). The collapse control sits outside the frame (content script). */
export function PanelTabRow({ signedIn, active, onSelect, credits, account }: { signedIn: boolean; active: PanelTabId; onSelect: (id: PanelTabId) => void; credits?: ReactNode; account: ReactNode }) {
  const tabButton = ({ id, label, Icon }: PanelTab) => Icon ? <Hint key={id} label={label}>
    <Button type="button" variant="icon" size="S" iconOnly aria-label={label}
      aria-current={active === id ? 'page' : undefined} onClick={() => onSelect(id)}>
      <Icon size={18} />
    </Button>
  </Hint> : null;
  return <nav className="extension-tabs" data-signed-out={signedIn ? undefined : true} aria-label="PostMine tabs">
    {signedIn ? PANEL_TABS.filter((tab) => tab.id !== 'context').map(tabButton) : null}
    <span className="extension-grow" />
    {signedIn ? <>{tabButton(PANEL_TABS.find((tab) => tab.id === 'context')!)}{credits}{account}</> : null}
  </nav>;
}
