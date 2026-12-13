'use client';

import { useEffect, useLayoutEffect, useState } from 'react';
import { useTranslations } from 'next-intl';
import { useProductsScope } from '@/components/context/products/product-model';
import { ProfileScreen } from '@/components/dash/profile/profile-screen';
import { LocalIntegrations } from '@/components/dash/profile/local-integrations';
import { AccountTabs } from '@/components/dash/profile/account-tabs';
import { useOAuthReturnToast } from '@/components/connections/use-oauth-return-toast';
import { DashPageSlotsOwner, useDashNavigation } from './dash-app-shell';
import { PostsWorkspaceMount, RepliesBootstrap } from './posts/posts-workspace-mount';
import { PlansScreen } from '@/components/billing/plans-screen';
import { usePlanReturn, useTopUpReturn } from '@/components/billing/use-topup-purchase';
import { LowCreditBanner } from './home/low-credit-banner';
import { useDashModals } from './dash-modals';
import { useLiveCreditSnapshot } from './ai-credit-usage';
import { FeedsScreen } from './feeds/feeds-screen';
import { FeedsPageSkeleton } from './feeds/feeds-page-skeleton';
import { feedsShapeMode } from './feeds/feeds-shape';
import type { ShellListShape } from '@/lib/dashboard/shell-list-shape';
import { MyRepliesScreen } from './my-replies/my-replies-screen';
import { AnalyticsView } from './x-analytics/analytics-view';
import { HomeScreen } from './home/home-screen';
import { captureHomeNavigationActivation, type HomeNavigationActivation } from './home/use-home';
import { HomeMissions, HomeMissionsScope } from './home/missions/home-missions';
import { useComposerSurface } from './composer/composer-surface';
import type { ComposerController } from './composer/use-composer';
import { useConnections } from '@/components/connections/use-connections';
import analyticsStyles from './x-analytics/x-analytics.module.css';
import homeStyles from './home/home.module.css';
import { OnboardingContextSections } from '@/components/context/onboarding-context-sections';
import { AgentAccessPane } from './profile/agent-access';
import { useContextSections } from '@/components/context/use-context-sections';
import { feedPreselection } from '@/lib/onboarding/feed-preselection';
import { PostStudioPage } from './post-studio/post-studio-page';
import contextStyles from '@/components/context/onboarding-context.module.css';
import accountStyles from './profile/account.module.css';
import type { HomeAnalyticsHistory } from '@/lib/x-analytics/types';
import { useTabMemory, useTabMemoryGeneration } from './tab-memory';
import { setRepliedMarksOwner } from './engage/replied-marks';

/** The existing connection projection fences only a retained Home origin, never transport eligibility. */
function HomeComposerScope({ authUserId, activeProjectId, composer }: {
  authUserId: string; activeProjectId: string; composer: ComposerController;
}) {
  const { connections, settled, error, hasValue } = useConnections();
  const scope = JSON.stringify([authUserId, activeProjectId]);
  const xAccountId = hasValue || settled && !error
    ? connections.x ? connections.x.xConnection?.externalUserId ?? undefined : null : undefined;
  const { setHomeScope } = composer;
  useLayoutEffect(() => setHomeScope(scope, xAccountId), [setHomeScope, scope, xAccountId]);
  return null;
}

type DashboardGridProps = {
  authUserId: string; activeProjectId: string; initialHomeAnalyticsHistory: HomeAnalyticsHistory; initialListShape: ShellListShape;
  localIntegrations?: boolean;
  /** The server's instant for this request (the page captures it once): the pending Queue shape reads only this. */
  serverNow: number;
};

export function DashboardGrid(props: DashboardGridProps) {
  useProductsScope(props.activeProjectId);
  const scope = JSON.stringify([props.authUserId, props.activeProjectId]);
  return <DashboardGridBody key={scope} {...props} />;
}

function DashboardGridBody({ authUserId, activeProjectId, initialHomeAnalyticsHistory, initialListShape, serverNow, localIntegrations }: DashboardGridProps) {
  const { tab, activeNavItem, selectTab, selectNavItem, mobileProfile, profileName, profileHandle, accountPane, selectAccountPane, homeAddress } = useDashNavigation();
   
  useTopUpReturn();
  usePlanReturn();
  const accountT = useTranslations('dashboard.account');
  const accountMcpT = useTranslations('dashboard.account.mcp');
  const inAccount = tab === 'profile' || tab === 'website';
  const composer = useComposerSurface();
  const memory = useTabMemory();
  const account = useTabMemoryGeneration(memory, 'connections-identity');
  const [navigationActivation, setNavigationActivation] = useState<HomeNavigationActivation | null>(null);
  const scope = JSON.stringify([authUserId, activeProjectId]);
  const home = tab === 'posts' && activeNavItem === 'home';
  const showPosts = tab === 'posts' && !home;
  const { billing, creditSnapshot, plansRequest } = useDashModals();
  // The live shared balance, the sidebar pill's source (founder rules F5); unknown after a failed refresh.
  const liveSnapshot = useLiveCreditSnapshot(creditSnapshot);
  const plansT = useTranslations('dashboard.plansPage');
  const [postsRetention, setPostsRetention] = useState(() => ({ scope, visited: showPosts }));
  if (postsRetention.scope !== scope || (showPosts && !postsRetention.visited)) {
    setPostsRetention({ scope, visited: showPosts });
  }
  const legacyPresent = !home && tab !== 'feeds' && tab !== 'analytics' && tab !== 'myReplies' && tab !== 'plans' && tab !== 'postStudio';
  const [bootstrapPresence, setBootstrapPresence] = useState(legacyPresent);
  if (legacyPresent && !bootstrapPresence) setBootstrapPresence(true);
  const bootstrapEligible = tab !== 'feeds' && tab !== 'analytics' && tab !== 'myReplies' && tab !== 'postStudio' && (legacyPresent || bootstrapPresence);
  const setHomeScope = composer?.setHomeScope;
  useLayoutEffect(() => {
    setHomeScope?.(scope);
    return () => setHomeScope?.(null);
  }, [setHomeScope, scope]);
  useEffect(() => {
    // Existing desktop/mobile Home callbacks live outside the Grid. Observe their annotated,
    // trusted click without changing navigation or inventing a new Home control.
    const activate = (event: MouseEvent) => {
      if (!event.isTrusted || !(event.target instanceof Element)) return;
      const target = event.target.closest<HTMLButtonElement>('button[data-nav="home"],button[data-tabbar="home"]');
      if (target && !target.disabled) setNavigationActivation(captureHomeNavigationActivation(authUserId, activeProjectId));
    };
    document.addEventListener('click', activate, true);
    return () => document.removeEventListener('click', activate, true);
  }, [authUserId, activeProjectId]);
   
  useEffect(() => setRepliedMarksOwner(authUserId), [authUserId]);
  const tAnalytics = useTranslations('xAnalytics');
  const feedsT = useTranslations('dashboard.feeds');
  const context = useContextSections(activeProjectId, tab === 'website' ? 'context' : tab === 'feeds' ? 'feeds' : null);

  useOAuthReturnToast();

  const accountTabs = inAccount ? <AccountTabs active={tab === 'website' ? 'context' : accountPane}
    onGeneral={() => { selectTab('profile'); selectAccountPane('general'); }}
    onBilling={() => { selectTab('profile'); selectAccountPane('billing'); }}
    onMcp={() => { selectTab('profile'); selectAccountPane('mcp'); }}
    onContext={() => selectTab('website')} /> : null;
  return (
    <>
      <RepliesBootstrap eligible={bootstrapEligible} />
      <div
        id="dash-panel-posts"
        className={`dash-canvas${home ? ` ${analyticsStyles.homeCanvas}` : ''}`}
        role="tabpanel"
        tabIndex={0}
        hidden={tab !== 'posts'}
      >
        {/* Retain the visited workspace; only the visible posts page owns the shared header. */}
        <DashPageSlotsOwner owns={tab === 'posts'}>
        <HomeMissionsScope authUserId={authUserId} />
        {composer && (home || composer.homeSeeded) ? <HomeComposerScope key={`composer-scope:${scope}`} authUserId={authUserId} activeProjectId={activeProjectId} composer={composer} /> : null}
        {home ? <LowCreditBanner /> : null}
        {home && composer ? <HomeScreen key={`home-screen:${scope}`} authUserId={authUserId} activeProjectId={activeProjectId}
          initialHomeAnalyticsHistory={initialHomeAnalyticsHistory}
          navigationActivation={navigationActivation} composer={composer} missionSlot={<HomeMissions />} homeAddress={homeAddress}
          viewer={{ projectId: activeProjectId, avatarUrl: mobileProfile.avatarUrl, initials: mobileProfile.initials, verified: mobileProfile.verified, name: profileName, handle: profileHandle ?? null }}
          onOpenQueue={() => selectNavItem('queue')} /> : null}
        <div key={`posts:${scope}`} className={`${analyticsStyles.postsHost} ${homeStyles.retainedWorkspace}`} hidden={home}>
          {showPosts || (postsRetention.scope === scope && postsRetention.visited) ? <PostsWorkspaceMount key={account} active={tab === 'posts' && !home} activeProjectId={activeProjectId} initialQueueCounts={account === 0 ? initialListShape.queueCounts : null} initialQueueLayout={account === 0 ? initialListShape.queueLayout : null} initialQueueNow={serverNow} /> : null}
        </div>
        </DashPageSlotsOwner>
      </div>
      {tab === 'website' ? (
        <div
          id="dash-panel-website"
          className={`dash-canvas dash-canvas-secondary ${contextStyles.contextCanvas} ${accountStyles.canvas}`}
          role="tabpanel"
          aria-labelledby="dash-panel-website-title"
          tabIndex={0}
          data-account-canvas
        >
          <span id="dash-panel-website-title" className="sr-only">{accountT('context')}</span>
          <div className={accountStyles.frame}>
            {accountTabs}
            <OnboardingContextSections activeProjectId={activeProjectId} context={context} />
          </div>
        </div>
      ) : null}
      {tab === 'profile' ? (
        <div
          id="dash-panel-profile"
          className={`dash-canvas dash-canvas-secondary ${accountStyles.canvas}`}
          role="tabpanel"
          aria-labelledby="dash-panel-profile-title"
          tabIndex={0}
          data-account-canvas
        >
          <span id="dash-panel-profile-title" className="sr-only">{accountPane === 'mcp' ? accountMcpT('navLabel') : accountT(accountPane)}</span>
          <div className={accountStyles.frame}>
            {accountTabs}
            {accountPane === 'mcp' ? <AgentAccessPane /> : <ProfileScreen pane={accountPane} Integrations={localIntegrations ? LocalIntegrations : undefined} />}
          </div>
        </div>
      ) : null}
      {tab === 'feeds' ? (
        <div id="dash-panel-feeds" className="dash-canvas" role="tabpanel" aria-label={feedsT('title')}>
          {context.sections || context.failed ? <FeedsScreen key={account} activeProjectId={activeProjectId} initialMode={feedsShapeMode(initialListShape.feedsCount)} initialPresetSlugs={context.sections ? feedPreselection(context.sections.interests) : []} />
            : <FeedsPageSkeleton mode={feedsShapeMode(initialListShape.feedsCount)} />}
        </div>
      ) : null}
      {tab === 'analytics' ? (
        <div id="dash-panel-analytics" className="dash-canvas" role="tabpanel" aria-label={tAnalytics('title')}>
          <AnalyticsView key={account} />
        </div>
      ) : null}
      {tab === 'myReplies' ? (
        <div id="dash-panel-my-replies" className="dash-canvas" role="tabpanel">
          <MyRepliesScreen key={account} initialCount={initialListShape.myRepliesCount} />
        </div>
      ) : null}
      {tab === 'postStudio' ? (
        <div id="dash-panel-post-studio" className="dash-canvas" role="tabpanel">
          <PostStudioPage />
        </div>
      ) : null}
      {tab === 'plans' ? (
        <div id="dash-panel-plans" className="dash-canvas" role="tabpanel" aria-label={plansT('title')}>
          <PlansScreen
            billing={billing ?? null}
            snapshot={liveSnapshot}
            preferredTier={plansRequest?.preferredTier}
            preferredInterval={plansRequest?.preferredInterval}
            focusTopUp={plansRequest?.section === 'topup' ? plansRequest.revision : undefined}
          />
        </div>
      ) : null}
    </>
  );
}
