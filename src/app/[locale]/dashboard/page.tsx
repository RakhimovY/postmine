


import type { Metadata } from 'next';
import { setRequestLocale, getTranslations } from 'next-intl/server';
import { redirect } from '@/i18n/navigation';
import { isSelfHostOriginPair } from '@/lib/csp';
import { resolveServerAuth } from '@/lib/services/supabase-server';
import { resolveActiveProject } from '@/lib/projects/active-server';
import { DashboardGrid } from '@/components/dash/dashboard-grid';
import { createAdminSupabase } from '@/lib/services/supabase';
import { getDefaultWorkspace } from '@/lib/workspace';
import { liveXUserId } from '@/lib/x-analytics/scheduler';
import { analyticsScopeKey, readHomeAnalyticsHistory } from '@/lib/x-analytics/store';
import type { HomeAnalyticsHistory } from '@/lib/x-analytics/types';
import { readShellListShape, type ShellListShape } from '@/lib/dashboard/shell-list-shape';

type Props = {
  params: Promise<{ locale: string }>;
};

export const dynamic = 'force-dynamic';

const UNKNOWN_LIST_SHAPE: ShellListShape = { queueCounts: null, queueLayout: null, myRepliesCount: null, feedsCount: null };

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const { locale } = await params;
  const t = await getTranslations({ locale, namespace: 'dashboard' });
  return {
    title: t('seo.title'),
    description: t('seo.description'),
    robots: { index: false, follow: false },
  };
}

/** The owner's default workspace and live X account: one scope shared by the analytics read and the list shape. */
async function resolveDashScope(userId: string): Promise<{ workspaceId: string; xUserId: string | null } | null> {
  try {
    const workspaceId = (await getDefaultWorkspace(userId)).id;
    return { workspaceId, xUserId: await liveXUserId(createAdminSupabase(), workspaceId) };
  } catch {
    return null;
  }
}

/** The analytics API's own scope (owner workspace + live X id); unreadable truth stays unknown, never false. */
async function initialHomeAnalyticsHistory(scope: { workspaceId: string; xUserId: string | null } | null): Promise<HomeAnalyticsHistory> {
  if (scope === null || scope.xUserId === null) return null;
  const analyticsScope = { workspaceId: scope.workspaceId, xUserId: scope.xUserId };
  try {
    return await readHomeAnalyticsHistory(analyticsScope);
  } catch {
    return { scopeKey: analyticsScopeKey(analyticsScope), hasData: null };
  }
}

export default async function DashboardPage({ params }: Props) {
   
  const serverNow = new Date().getTime();
  const { locale } = await params;
  setRequestLocale(locale);

  // Use the same verified-claim resolver as the sibling layout so page data cannot drift onto
  // a second auth path or dereference a null user after an independent network revalidation.
  const { user, isAnonymous, error: authError } = await resolveServerAuth({ includeUserMetadata: true });
  if (authError || !user) {
    const expired = authError ? '&expired=1' : '';
    redirect({
      href: `/login?next=${encodeURIComponent(`/${locale}/dashboard`)}${expired}`,
      locale,
    });
    return null;
  }
  const [{ projectId: activeProjectId }, dashScope] = await Promise.all([
    resolveActiveProject(user.id), resolveDashScope(user.id),
  ]);
   
  const [homeAnalyticsHistory, initialListShape] = await Promise.all([
    initialHomeAnalyticsHistory(dashScope),
    dashScope === null ? UNKNOWN_LIST_SHAPE : readShellListShape({
      userId: user.id, workspaceId: dashScope.workspaceId, projectId: activeProjectId, xUserId: dashScope.xUserId,
    }),
  ]);

  return <DashboardGrid authUserId={user.id} activeProjectId={activeProjectId} initialHomeAnalyticsHistory={homeAnalyticsHistory}
    initialListShape={initialListShape} serverNow={serverNow} localIntegrations={!isAnonymous && isSelfHostOriginPair()} />;
}
