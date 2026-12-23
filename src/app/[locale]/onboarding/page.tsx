import type { Metadata } from 'next';
import { headers } from 'next/headers';
import { userAgent } from 'next/server';
import { setRequestLocale } from 'next-intl/server';
import { redirect } from '@/i18n/navigation';
import { resolveServerAuth } from '@/lib/services/supabase-server';
import { createAdminSupabase } from '@/lib/services/supabase';
import { initOnboarding, resolveOnboardingScope } from '@/lib/onboarding/server';
import { readStatus, type Admin } from '@/lib/onboarding/store';
import { OnboardingError, type Scope, type Status } from '@/lib/onboarding/types';
import { extensionInstallUrl } from '@/lib/extension-availability';
import { OnboardingFlow } from '@/components/onboarding/onboarding-flow';
import { localReadSourceGate } from '@/components/auth/local-read-source-gate';

export const dynamic = 'force-dynamic';

 
export const metadata: Metadata = { robots: { index: false, follow: false } };



async function dealFirstDeck(admin: Admin, scope: Scope, empty: Status): Promise<Status> {
  try {
    await initOnboarding(admin, scope);
    return await readStatus(admin, scope);
  } catch {
    return empty;
  }
}

export default async function OnboardingPage({ params }: { params: Promise<{ locale: string }> }) {
  const { locale } = await params;
  setRequestLocale(locale);
  const { user, error, isAnonymous } = await resolveServerAuth({ includeUserMetadata: true });
  if (error || !user) {
    redirect({ href: `/login?next=${encodeURIComponent(`/${locale}/onboarding`)}${error ? '&expired=1' : ''}`, locale });
    return null;
  }
  let scope;
  try {
    scope = await resolveOnboardingScope(user.id);
  } catch (error) {
    if (error instanceof OnboardingError && (error.code === 'not_connected' || error.code === 'reconnect_required')) {
      redirect({ href: '/dashboard', locale });
      return null;
    }
    throw error;
  }
  const gate = await localReadSourceGate(scope, isAnonymous);
  if (gate) return gate;
  // Query parameters cannot select Accounts or enable the optional install step.
  // Uncached: the post-init re-read must not be deduped against the pre-init read in this same render.
  const admin = createAdminSupabase({ uncachedReads: true });
  const persisted = await readStatus(admin, scope);
  if (persisted.completedAt) {
    redirect({ href: '/dashboard', locale });
    return null;
  }
  const status = persisted.deck.cards.length === 0 ? await dealFirstDeck(admin, scope, persisted) : persisted;
  // The Chrome extension cannot be installed on a phone or tablet, so they get no install step.
  const device = userAgent({ headers: await headers() }).device.type;
  const extensionUrl = device === 'mobile' || device === 'tablet' ? null : extensionInstallUrl();
  return <OnboardingFlow initialStatus={status} extensionUrl={extensionUrl} />;
}
