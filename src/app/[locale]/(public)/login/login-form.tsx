'use client';

/** X-only sign-in; pending landing URLs remain untouched until authenticated return. */

import { useEffect, useState } from 'react';
import { useSearchParams } from 'next/navigation';
import { createBrowserSupabase } from '@/lib/services/supabase';
import { sanitizeNext } from '@/lib/auth/safe-next';
import { track } from '@/lib/analytics';
import { oauthCallbackUrl } from '@/lib/auth/oauth-callback-url';
import { X_LOGIN_ADDITIONAL_SCOPES } from '@/lib/connections/x-scopes';
import { notify } from '@/lib/toast';
import { isSelfHostOriginPair } from '@/lib/csp';
import { LocalXSetup } from '@/components/auth/local-x-setup';
import {
  OAuthProviderButtons,
  type OAuthProvider,
} from '@/components/auth/oauth-provider-buttons';

interface Props {
  locale: string;
  t: {
    x: string;
    sessionExpired: string;
    xReconnect: string;
    authFailed: string;
  };
}

export function LoginForm({ locale, t }: Props) {
  const [oauthLoading, setOauthLoading] = useState<OAuthProvider | null>(null);
  const searchParams = useSearchParams();
  const rawCallbackError = searchParams.get('error');
  const callbackMessage = rawCallbackError
    ? t.authFailed
    : searchParams.get('expired') === '1'
      ? t.sessionExpired
      : searchParams.get('notice') === 'x_reconnect'
        ? t.xReconnect
        : null;

   
  // The stable id keeps a re-render or a back-navigation to the same URL at exactly one card.
  useEffect(() => {
    if (!callbackMessage) return;
    notify({ type: 'error', title: callbackMessage, id: 'login-callback' });
  }, [callbackMessage]);

  function resolveNext(): string {
    return sanitizeNext(searchParams.get('next'), `/${locale}/dashboard`);
  }

  async function handleOAuth(provider: OAuthProvider) {
    setOauthLoading(provider);
    track('login_started', { provider });

    const origin =
      (typeof process !== 'undefined' && process.env.NEXT_PUBLIC_ORIGIN?.trim()) ||
      window.location.origin;

    const supabase = createBrowserSupabase();
    await supabase.auth.signInWithOAuth({
      provider,
      options: {
        redirectTo: oauthCallbackUrl(origin, resolveNext(), provider),
         
        // (users.email, tweet.read, users.read, offline.access); these are the ONLY additional
        // scopes we ask for, derived from the shared unified set. @supabase/auth-js takes a
        // space-separated string here.
        scopes: X_LOGIN_ADDITIONAL_SCOPES.join(' '),
      },
    });
    setOauthLoading(null);
  }

  const buttons = (onSelect: (provider: OAuthProvider) => void, loading = oauthLoading) => (
    <OAuthProviderButtons labels={{ x: t.x }} loading={loading} onSelect={onSelect} />
  );
  if (!isSelfHostOriginPair()) return buttons(handleOAuth);
  return (
    <LocalXSetup onConfigured={() => handleOAuth('x')}>
      {(check, busy) => buttons(check, busy ? 'x' : oauthLoading)}
    </LocalXSetup>
  );
}
