


import { isSelfHostOriginPair } from '@/lib/csp';
import '@/app/app.css';
import { redirect } from '@/i18n/navigation';
import { setRequestLocale } from 'next-intl/server';
import { resolveServerAuth } from '@/lib/services/supabase-server';
import { provisionWorkspace, getDefaultWorkspace } from '@/lib/workspace';
import { resolveOnboardingScope } from '@/lib/onboarding/server';
import { readStatus } from '@/lib/onboarding/store';
import { OnboardingError } from '@/lib/onboarding/types';
import { readBillingRow } from '@/lib/billing';
import { DashShell } from '@/components/dash/dash-shell';
import { isReservedAuthEmail } from '@/lib/auth/reserved-email';
import { TimezoneCapture } from '@/components/app/timezone-capture';
import { ActivityBeacon } from '@/components/dash/x-analytics/activity-beacon';
import { ClickSpark } from '@/components/ui/click-spark';
import { dashboardBillingSnapshot } from '@/lib/billing-snapshot';
import { readDashboardBilling } from '@/lib/ai-credits/dashboard-snapshot';
import { createAdminSupabase } from '@/lib/services/supabase';
import { logWarn } from '@/lib/log';
import { ThemeProvider } from '@/components/app/theme-provider';
import { appThemeViewport, readServerTheme } from '@/lib/app-theme-server';
import { readEngageConsentAt } from '@/lib/engage-consent';
import { EngageConsentProvider } from '@/components/dash/engage/engage-consent-provider';
import { isXPremium } from '@/lib/platforms/types';
import { resolveActiveProject } from '@/lib/projects/active-server';
import { projectXConnection, type XConnectionRow } from '@/lib/connections/x-connection-view';
import { EndSessionForXReconnect } from '@/components/connections/end-session-for-x-reconnect';
import { localReadSourceGate } from '@/components/auth/local-read-source-gate';

/** The stored X identity the sidebar profile card and the Composer show. */
type StoredXIdentity = { accountRef: string; displayName: string | null; avatarUrl: string | null; verified: boolean; reconnectRequired: boolean };



async function readStoredXIdentity(workspaceId: string): Promise<StoredXIdentity | null> {
  const { data, error } = await createAdminSupabase()
    .from('social_accounts')
    .select('account_ref, display_name, status, token_expires_at, meta, avatar_url:meta->>avatarUrl, subscription_type:meta->subscription_type, is_premium:meta->is_premium')
    .eq('workspace_id', workspaceId)
    .eq('platform', 'x')
    .is('disconnected_at', null)
    .maybeSingle();
  if (error) throw new Error(`stored X identity read failed: ${error.code ?? 'unknown'}`);
  if (!data) return null;
  const row = data as XConnectionRow & {
    display_name: string | null; avatar_url: string | null; subscription_type: unknown; is_premium: unknown;
  };
   
  const verified = isXPremium({ meta: { subscription_type: row.subscription_type, is_premium: row.is_premium } });
  // The stored projection decides (projectXConnection): a missing write or offline scope is reconnect-required too.
  const reconnectRequired = projectXConnection(row).reconnectRequired;
  return { accountRef: row.account_ref, displayName: row.display_name, avatarUrl: row.avatar_url, verified, reconnectRequired };
}

type Props = {
  children: React.ReactNode;
  params: Promise<{ locale: string }>;
};

export const dynamic = 'force-dynamic';
export const generateViewport = appThemeViewport;

export default async function DashboardLayout({ children, params }: Props) {
  const { locale } = await params;
  setRequestLocale(locale);
  const themePreference = await readServerTheme();

  // ---- Auth guard (mirrors (app)/layout.tsx) -----------------------------
   
  // { user: null, error: null } is a genuinely unauthenticated request and
  // falls through to the login redirect (no retry).
  let result = await resolveServerAuth({ includeUserMetadata: true });
  if (result.error) {
    result = await resolveServerAuth({ includeUserMetadata: true });
  }
  const user = result.user;

  if (result.error || !user) {
    const expired = result.error ? '&expired=1' : '';
    redirect({
      href: `/login?next=${encodeURIComponent(`/${locale}/dashboard`)}${expired}`,
      locale,
    });
    return null; // TypeScript narrowing
  }

  // Profile metadata comes from the same verified claims read as the auth guard, with no second
  // Supabase Auth request on the dashboard's critical path.
  const avatarUrl =
    typeof user.user_metadata?.avatar_url === 'string'
      ? user.user_metadata.avatar_url
      : typeof user.user_metadata?.picture === 'string'
        ? user.user_metadata.picture
        : null;

  // ---- Workspace + billing bootstrap (idempotent, parallelized) ----------
  await provisionWorkspace(user.id);

   
  // Runs in the layout, before dashboard UI or the Home curtain streams: an owner who has not finished
  // onboarding is redirected to /onboarding. A disconnected owner keeps the dashboard connect journey.
  let onboardingScope;
  try {
    onboardingScope = await resolveOnboardingScope(user.id);
  } catch (error) {
    if (!(error instanceof OnboardingError) || !['not_connected', 'reconnect_required'].includes(error.code)) throw error;
  }
  const gate = onboardingScope && await localReadSourceGate(onboardingScope, result.isAnonymous);
  if (gate) return <ThemeProvider initialPreference={themePreference}>{gate}</ThemeProvider>;
  if (onboardingScope && !(await readStatus(createAdminSupabase(), onboardingScope)).completedAt) {
     
    const stored = await readStoredXIdentity(onboardingScope.workspaceId).catch(() => null);
    if (stored?.reconnectRequired) return <EndSessionForXReconnect />;
    redirect({ href: '/onboarding', locale });
    return null; // TypeScript narrowing
  }

  const workspaceRead = getDefaultWorkspace(user.id);
   
  const [workspace, { row: billingRow, creditSnapshot }, xAccount, engageConsentAt, activeProject] = await Promise.all([
    workspaceRead,
    isSelfHostOriginPair() ? { row: null, creditSnapshot: null } : readDashboardBilling({
      client: createAdminSupabase(),
      accountId: user.id,
      readRow: (effectiveEntitlement) => readBillingRow(user.id, { effectiveEntitlement }),
      onSnapshotUnavailable: (error) => {
        logWarn('ai-credits', 'snapshot_unavailable', {
          accountId: user.id,
          error: error instanceof Error ? error.name : 'UnknownError',
        });
      },
    }),
     
    // card keeps the sign-in identity and the dashboard stays available.
    workspaceRead
      .then((current) => readStoredXIdentity(current.id))
      .catch((error: unknown) => {
        logWarn('connections/x', 'identity_unavailable', {
          userId: user.id,
          error: error instanceof Error ? error.name : 'UnknownError',
        });
        return null;
      }),
     
    readEngageConsentAt(user.id).catch(() => null),
    resolveActiveProject(user.id),
  ]);
  // A reconnect-required X grant ends the PostMine session: the client signs out through the existing route and
  // login shows the reconnect notice. No dashboard renders for this owner.
  if (xAccount?.reconnectRequired) return <EndSessionForXReconnect />;
  const xAvatarUrl = xAccount?.avatarUrl ?? null;

  const billing = await dashboardBillingSnapshot(user.id, billingRow);

  return (
    <ThemeProvider initialPreference={themePreference}>
      <ClickSpark />
      <EngageConsentProvider acceptedAt={engageConsentAt}>
        <DashShell
        activeProjectId={activeProject.projectId}
        user={{
          id: user.id,
          email: isReservedAuthEmail(user.email) ? '' : (user.email ?? ''),
          handle: xAccount
            ? xAccount.accountRef.replace(/^@/, '')
            : typeof user.user_metadata?.user_name === 'string' ? user.user_metadata.user_name : undefined,
          name: xAccount
            ? xAccount.displayName ?? xAccount.accountRef.replace(/^@/, '')
            : (typeof user.user_metadata?.full_name === 'string'
              ? user.user_metadata.full_name
              : typeof user.user_metadata?.name === 'string'
                ? user.user_metadata.name
                : ''),
        }}
        verified={xAccount?.verified ?? false}
        avatarUrl={xAccount ? xAvatarUrl : avatarUrl}
        billing={billing}
        locale={locale}
        creditSnapshot={creditSnapshot}
      >
        {children}
        </DashShell>
      </EngageConsentProvider>
      <TimezoneCapture
        needsCapture={workspace.timezone === null}
        workspaceId={workspace.id}
      />
      <ActivityBeacon />
    </ThemeProvider>
  );
}
