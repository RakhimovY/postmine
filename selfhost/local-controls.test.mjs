import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, expect, test, vi } from 'vitest';
import { useDashNavigation } from '@/components/dash/dash-navigation';
import { DashAppShell } from '@/components/dash/dash-app-shell';
import { LowCreditBanner } from '@/components/dash/home/low-credit-banner';
import { AccountMenu } from '../extension/src/panel/account-menu';

vi.mock('next-intl', () => ({ useTranslations: () => (key) => key }));
vi.mock('next/navigation', () => ({ useSearchParams: () => new URLSearchParams('view=profile&pane=billing&selfHost=true') }));
vi.mock('@/i18n/navigation', () => ({ Link: 'a' }));
vi.mock('@/components/dash/post-studio/daily-ensure', () => ({ useDailyEnsure: () => {} }));
vi.mock('@/components/dash/dash-modals', () => ({ useDashModals: () => ({}) }));
vi.mock('@/components/dash/ai-credit-usage', () => ({ useLiveCreditSnapshot: () => null, useOptionalAiCreditUsage: () => ({}) }));
vi.mock('@/components/billing/use-billing-display', () => ({ useBillingDisplay: () => ({}) }));
vi.mock('@/components/billing/billing-state', () => ({ lowCreditLevel: () => 'zero' }));
vi.mock('@/components/dash/credit-balance-popover', () => ({ CreditBalancePopover: () => 'Credit balance' }));
vi.mock('@/components/dash/composer/composer-surface', () => ({
  ComposerProvider: ({ children }) => children, ComposerColumn: () => null, useComposerSurface: () => null,
}));
vi.mock('@/components/dash/chat/chat-panel', () => ({ ChatPanel: () => null }));
vi.mock('@/components/dash/chat/chat-launchers', () => ({ ChatSidebarLauncher: () => null, ChatTabbarLauncher: () => null }));
vi.mock('@/components/dash/account/profile-menu', () => ({ ProfileMenu: ({ billing }) => billing ? 'Upgrade' : 'Profile' }));
vi.mock('@/components/app/theme-provider', () => ({ ThemeProvider: ({ children }) => children, useAppTheme: () => ({}) }));

function ActivePane() { return 'Pane: ' + useDashNavigation().accountPane; }

afterEach(() => vi.unstubAllEnvs());

test.each([true, false])('zero balance controls with self-host pair %s', (local) => {
  vi.stubEnv('NEXT_PUBLIC_ORIGIN', local ? 'http://localhost:3004' : 'https://example.org');
  vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', 'http://localhost:54364');
  const sidebar = renderToStaticMarkup(createElement(DashAppShell, {
    userEmail: 'sample@example.org', profileName: 'Sample', labels: { nav: { items: {}, groups: {}, upgrade: 'Upgrade' } },
  }, createElement(ActivePane)));
  expect(sidebar).toContain(local ? 'Pane: general' : 'Pane: billing');
  const banner = renderToStaticMarkup(createElement(LowCreditBanner));
  const menu = renderToStaticMarkup(createElement(AccountMenu, { identity: { name: 'Sample' } }));
  expect(sidebar.includes('Upgrade')).toBe(!local);
  expect(sidebar.includes('Credit balance')).toBe(!local);
  expect(banner.includes('getMore')).toBe(!local);
  expect(menu.includes('Upgrade')).toBe(!local);
});
