

import { COMPOSER_TABS, type ComposerTab } from '@/lib/composer-drafts/contract';
import { POSTS_WORKSPACE_CALENDAR_MODES, type PostsWorkspaceCalendarMode } from '@/components/dash/posts/workspace-contract';

/** Source sections of the Posts workspace. Bookmarks is Home; Replies is Mentions; Calendar is Queue. */
export const DASH_SOURCE_SECTIONS = ['bookmarks', 'replies', 'calendar'] as const;
export type DashSourceSection = (typeof DASH_SOURCE_SECTIONS)[number];

/** Read views own their address while the Posts workspace is unmounted. */
export const DASH_READ_VIEWS = ['feeds', 'analytics', 'myReplies', 'plans', 'profile', 'website', 'postStudio'] as const;
export type DashReadView = (typeof DASH_READ_VIEWS)[number];

export type DashTab = 'posts' | DashReadView;
/** Account's pane: General is the bare `?view=profile`; Billing adds `&pane=billing`, MCP adds `&pane=mcp`. */
export type AccountPane = 'general' | 'billing' | 'mcp';

export type DashAddressSearch = Pick<URLSearchParams, 'get'>;

/** The Queue address: the tab, mode and day the URL names, through the allow-lists the workspace restores with. */
export type CalendarAddress = { status: ComposerTab; mode: PostsWorkspaceCalendarMode; date: string | null };

export type InitialNavigation = {
  readView: DashReadView | null;
  tab: DashTab;
  sourceSection: DashSourceSection;
  accountPane: AccountPane;
  /** The source section this address names for its view, or null when the view addresses none. */
  addressedSection: DashSourceSection | null;
  /** The request names a section that is not a live source section: it is stripped from the address. */
  invalidSection: boolean;
  /** The Queue address; defaults apply when the URL names no valid value. */
  calendar: CalendarAddress;
};

const CALENDAR_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

/**
 * A calendar deep link is only honoured when it names a real day. `2026-02-31` matches the shape but is not a date,
 * and a silent shift to March 3 would show the user a day they did not ask for.
 */
function readCalendarDate(value: string | null): string | null {
  if (value === null || !CALENDAR_DATE_PATTERN.test(value)) return null;
  const parsed = new Date(`${value}T00:00:00Z`);
  return Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== value ? null : value;
}

/** The Queue's address from `status`, `mode` (or the legacy `calendar`) and `date`. */
export function readCalendarAddress(search: DashAddressSearch): CalendarAddress {
  const requestedMode = search.get('mode') ?? search.get('calendar');
  const mode = POSTS_WORKSPACE_CALENDAR_MODES.find((known) => known === requestedMode) ?? 'list';
  const requestedStatus = search.get('status');
  const status = COMPOSER_TABS.find((tab) => tab === requestedStatus) ?? 'scheduled';
  return { status, mode, date: readCalendarDate(search.get('date')) };
}

/**
 * `view` selects the read view or Posts; `section` is honoured only by Posts (Home or Mentions) and
 * by `view=calendar` (Queue); `pane=billing` and `pane=mcp` are honoured only by Account.
 */
export function resolveInitialNavigation(search: DashAddressSearch): InitialNavigation {
  const view = search.get('view');
  const readView = DASH_READ_VIEWS.find((known) => known === view) ?? null;
  const effectiveView = view ?? 'posts';
  const pane = readView === 'profile' ? search.get('pane') : null;
  const requested = search.get('section');
  const live = DASH_SOURCE_SECTIONS.find((section) => section === requested);
  const invalidSection = requested !== null && live === undefined;
  const addressedSection: DashSourceSection | null = effectiveView === 'calendar' ? 'calendar'
    : effectiveView === 'posts' ? (invalidSection ? 'bookmarks' : live === 'bookmarks' || live === 'replies' ? live : null)
      : null;
  return {
    readView,
    tab: readView ?? 'posts',
    sourceSection: addressedSection ?? 'bookmarks',
    accountPane: pane === 'billing' || pane === 'mcp' ? pane : 'general',
    addressedSection,
    invalidSection,
    calendar: readCalendarAddress(search),
  };
}
