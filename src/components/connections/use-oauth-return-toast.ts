'use client';

/** Consume full-page OAuth outcomes once, restore the exact local Chat carrier, and toast. */

import { useEffect } from 'react';
import { useTranslations } from 'next-intl';
import { notify } from '@/lib/toast';
import {
  acceptOAuthReturnFromUrl,
  clearOAuthReturnCarrierFromLocation,
} from '@/lib/connections/oauth-return';
import { PLATFORM_NAMES } from './connect-shared';

export function useOAuthReturnToast(): void {
  const tx = useTranslations('connections');

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const url = new URL(window.location.href);
    const fragment = new URLSearchParams(url.hash.slice(1));
    const fragmentError = fragment.get('error_code') ?? fragment.get('error');
    const fragmentRefused = fragment.has('error') || fragment.has('error_code');
    const connected = url.searchParams.get('connected');
    const rawError = url.searchParams.get('error') ?? fragmentError;
    const error = rawError === 'x_identity_collision' ? 'xLoginCollision'
      : rawError ? 'errOAuth' : null;
    const hasCarrier = url.searchParams.has('oauth_trigger') || url.searchParams.has('oauth_nonce');
    if (!connected && !rawError && !hasCarrier) return;

    const accepted = hasCarrier
      ? acceptOAuthReturnFromUrl(url)
      : {
        accepted: false,
        succeeded: false,
        conversationId: null,
        trigger: null,
      };

    if (hasCarrier && !accepted.accepted) {
      notify({ type: 'error', title: tx('errOAuth') });
    } else if (error || (connected && accepted.accepted && !accepted.succeeded)) {
      notify({ type: 'error', title: tx(error ?? 'errOAuth') });
    } else if (connected) {
      const name = (PLATFORM_NAMES as Record<string, string | undefined>)[connected];
      if (name) notify({ type: 'success', title: tx('connectedToast', { p: name }) });
    }

    // Outcome markers and the X publication carrier are always one-shot.
    url.searchParams.delete('connected');
    url.searchParams.delete('error');
    if (fragmentRefused) url.hash = '';
    window.history.replaceState(window.history.state, '', `${url.pathname}${url.search}${url.hash}`);
    clearOAuthReturnCarrierFromLocation();
  }, [tx]);
}
