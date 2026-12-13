import type { Metadata } from 'next';
import { headers } from 'next/headers';
import { redirect } from 'next/navigation';
import { getTranslations, setRequestLocale } from 'next-intl/server';
import { ThemeProvider } from '@/components/app/theme-provider';
import { getKey } from '@/lib/crypto';
import { checkAuthorizeRequest } from '@/lib/mcp/oauth-authorize';
import { sealConsentToken } from '@/lib/mcp/oauth-consent-token';
import { rateLimit, rateLimitIpIdentifier, RATE_LIMITS } from '@/lib/rate-limit';
import { siteOriginFor } from '@/lib/seo-alternates';
import { resolveServerAuth } from '@/lib/services/supabase-server';
import { ConsentCard, type ConsentCopy } from './consent-card';
import styles from './consent.module.css';




type Props = {
  params: Promise<{ locale: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
};

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const { locale } = await params;
  const t = await getTranslations({ locale, namespace: 'oauthConsent' });
  return { title: t('pageTitle'), robots: { index: false, follow: false } };
}

const firstLetter = (text: string): string => text.trim().charAt(0).toUpperCase() || '?';

async function consentCopy(locale: string, clientName: string, host: string): Promise<ConsentCopy> {
  const t = await getTranslations({ locale, namespace: 'oauthConsent' });
  return {
    title: t('title', { client: clientName }),
    request: t.rich('request', { domain: host, host: (chunks) => <strong className={styles.host}>{chunks}</strong> }),
    signedIn: t('signedIn'),
    notYou: t('notYou'),
    signInAnother: t('signInAnother'),
    access: t('access'),
    limitsLabel: t('limitsLabel'),
    limits: t('limits'),
    allow: t('allow'),
    deny: t('deny'),
    revoke: t('revoke'),
    back: t('back'),
    status: { unrecognised: t('status.unrecognised'), rateLimited: t('status.rateLimited') },
    scopes: {
      read_write: { label: t('scopes.read_write.label'), permissions: t.raw('scopes.read_write.permissions') as string[] },
      read: { label: t('scopes.read.label'), permissions: t.raw('scopes.read.permissions') as string[] },
    },
  };
}

export default async function AuthorizePage({ params, searchParams }: Props) {
  const { locale } = await params;
  setRequestLocale(locale);
  const query = await searchParams;
  const back = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    for (const item of Array.isArray(value) ? value : [value]) if (typeof item === 'string') back.append(key, item);
  }
  const returnTo = `/${locale}/oauth/authorize?${back.toString()}`;

  // Per network address, before sign-in: repeated authorize requests never reach the login redirect or the consent form.
  const requestHeaders = await headers();
  const limit = await rateLimit(RATE_LIMITS.oauthAuthorize, rateLimitIpIdentifier({ headers: requestHeaders }));
  if (!limit.success) {
    return (
      <ThemeProvider initialPreference="system">
        <ConsentCard copy={await consentCopy(locale, '', '')} status="rateLimited" backHref={`/${locale}`}
          client={{ name: '', logoSrc: null, initial: '' }} account={null} fields={{}} signInHref="" />
      </ThemeProvider>
    );
  }

  const auth = await resolveServerAuth();
  if (!auth.user || auth.isAnonymous) redirect(`/${locale}/login?next=${encodeURIComponent(returnTo)}`);

  const requestOrigin = `${requestHeaders.get('x-forwarded-proto') ?? 'http'}://${requestHeaders.get('host')}`;
  const check = await checkAuthorizeRequest(query, siteOriginFor(requestOrigin));
  if (!check.ok) {
    return (
      <ThemeProvider initialPreference="system">
        <ConsentCard copy={await consentCopy(locale, '', '')} status="unrecognised" backHref={`/${locale}`}
          client={{ name: '', logoSrc: null, initial: '' }} account={null} fields={{}} signInHref="" />
      </ThemeProvider>
    );
  }

  const { request, client } = check;
  const host = new URL(request.redirectUri).host;
  const email = auth.user.email ?? '';
  const serverNow = new Date().getTime();
  const fields = {
    client_id: request.clientId,
    redirect_uri: request.redirectUri,
    response_type: 'code',
    code_challenge: request.codeChallenge,
    code_challenge_method: 'S256',
    resource: request.resource,
    state: check.state,
  };
  return (
    <ThemeProvider initialPreference="system">
      <ConsentCard
        copy={await consentCopy(locale, client.clientName, host)}
        status={null}
        backHref={`/${locale}`}
        client={{ name: client.clientName, logoSrc: null, initial: firstLetter(client.clientName) }}
        account={{ email, initial: firstLetter(email) }}
        fields={{ ...fields, csrf_token: sealConsentToken(auth.user.id, fields, getKey(), serverNow) }}
        signInHref={`/api/auth/sign-out?${new URLSearchParams({ next: returnTo })}`}
      />
    </ThemeProvider>
  );
}
