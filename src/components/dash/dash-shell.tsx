


import { isSelfHostOriginPair } from '@/lib/csp';
import { getTranslations } from 'next-intl/server';
import { displayedBillingTier, type BillingSnapshot } from '@/components/billing/billing-state';
import { DashAppShell } from './dash-app-shell';
import { DashModalsProvider } from './dash-modals';
import { productLinkEnabled } from '@/lib/dashboard-flags';
import { ProductLinkEnabledProvider } from './product-link-context';

import { AiCreditUsageProvider } from './ai-credit-usage';
import type { AiCreditSnapshot } from '@/lib/ai-credits/snapshot';
import { TabMemoryOwner } from './tab-memory';
export interface DashShellProps {
  user: { id: string; email: string; name: string; handle?: string };
  activeProjectId: string;
  avatarUrl: string | null;
   
  verified: boolean;
  billing: BillingSnapshot | null;
  locale: string;
  creditSnapshot: AiCreditSnapshot | null;
  children: React.ReactNode;
}

/** Two-letter initials from the email local-part (matches the app Shell). */
function userInitials(email: string): string {
  const local = email.split('@')[0] ?? '';
  const parts = local.split(/[._-]/).filter(Boolean);
  if (parts.length >= 2) {
    return (parts[0][0] + parts[1][0]).toUpperCase();
  }
  return local.slice(0, 2).toUpperCase();
}

export async function DashShell({
  user,
  activeProjectId,
  avatarUrl,
  verified,
  billing,
  creditSnapshot,
  locale,
  children,
}: DashShellProps) {
  const tDash = await getTranslations({ locale, namespace: 'dashboard' });
  const tBilling = await getTranslations({ locale, namespace: 'billing' });
  const tAnalytics = await getTranslations({ locale, namespace: 'xAnalytics' });
  const tMcp = await getTranslations({ locale, namespace: 'dashboard.account.mcp' });

  // Client-safe tier line for the sidebar profile row. The destination itself carries billing
  // status detail; this compact chrome follows the accepted `Pro · My product` anatomy.
  const tier = displayedBillingTier(billing);
  const planStatusLabel = isSelfHostOriginPair() ? 'Self-hosted' : tier === 'free' ? tDash('info.free') : tBilling(`planName.${tier}`);
   
  // Subscription actions now live in the single AI credits and plans surface.
  const shell = (
    <ProductLinkEnabledProvider value={productLinkEnabled()}>
    <DashModalsProvider billing={billing} creditSnapshot={creditSnapshot}>
      <AiCreditUsageProvider initialSnapshot={creditSnapshot}>
      <TabMemoryOwner authUserId={user.id} activeProjectId={activeProjectId}>
        <DashAppShell
          userEmail={user.email}
          mcpLabel={tMcp('navLabel')}
          profileName={user.name}
          profileHandle={user.handle}
          userId={user.id}
          initials={userInitials(user.email || user.name)}
          avatarUrl={avatarUrl}
          verified={verified}
          planStatusLabel={planStatusLabel}
          planBadge={tier === 'free' ? null : planStatusLabel}
          creditPercent={creditSnapshot?.percentRemaining ?? null}
          labels={{
            myProfile: tDash('navigation.myProfile'),
            navigation: tDash('navigation.label'),
            openMenu: tDash('navigation.openMenu'),
            closeMenu: tDash('navigation.closeMenu'),
            collapseSidebar: tDash('navigation.collapseSidebar'),
            expandSidebar: tDash('navigation.expandSidebar'),
            nav: {
              items: {
                home: tDash('navigation.home'),
                queue: tDash('navigation.queue'),
                analytics: tAnalytics('title'),
                feeds: tDash('navigation.feeds'),
                mentions: tDash('navigation.mentions'),
                myReplies: tDash('nav.items.myReplies'),
                context: tDash('navigation.context'),
                postStudio: tDash('navigation.postStudio'),
              },
              groups: {
                engage: tDash('navigation.groupEngage'),
                create: tDash('navigation.groupCreate'),
                settings: tDash('navigation.groupSettings'),
              },
              createPost: tDash('navigation.createPost'),
              upgrade: tDash('navigation.upgrade'),
              more: tDash('navigation.more'),
              accountMenu: tDash('navigation.accountMenu'),
              accountSettings: tDash('navigation.accountSettings'),
              logOut: tDash('navigation.logOut'),
              howCreditsWork: tDash('navigation.howCreditsWork'),
            },
            sources: {
              label: tDash('postsV3.sourceNavigation'),
              replies: tDash('postsV3.sources.replies'),
              calendar: tDash('postsV3.sources.calendar'),
            },
            profile: {
              signOut: tDash('signOut'),
              close: tDash('modals.close'),
            },
          }}
        >
          {children}
        </DashAppShell>
      </TabMemoryOwner>
      </AiCreditUsageProvider>
    </DashModalsProvider>
    </ProductLinkEnabledProvider>
  );

  return shell;
}
