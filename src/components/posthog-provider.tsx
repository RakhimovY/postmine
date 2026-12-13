'use client';




import { useEffect } from 'react';

import { createBrowserSupabase } from '@/lib/services/supabase';
import { initPostHog, identifyPostHog, resetPostHog } from '@/lib/posthog-client';
import { setAnalyticsDemo } from '@/lib/analytics';

export function PostHogProvider() {
  useEffect(() => {
    const ph = initPostHog();
    const supabase = createBrowserSupabase();

    const identifyCurrent = async () => {
      const { data } = await supabase.auth.getSession();
      const user = data.session?.user;
      setAnalyticsDemo(user?.is_anonymous === true);
      if (ph && user) identifyPostHog(user.id, user.email);
    };

    const {
      data: { subscription },
    } = supabase.auth.onAuthStateChange((event, session) => {
      if (session?.user) {
        setAnalyticsDemo(session.user.is_anonymous === true);
        if (ph) identifyPostHog(session.user.id, session.user.email);
      } else if (event === 'SIGNED_OUT') {
        setAnalyticsDemo(false);
        if (ph) resetPostHog();
      }
    });
    void identifyCurrent();

    // Accepting consent flips PostHog from opted-out to capturing; the identify
    // that ran at login was dropped while opted-out, so re-identify now.
    const onConsent = () => {
      void identifyCurrent();
    };
    window.addEventListener('pm:consent-changed', onConsent);

    return () => {
      subscription.unsubscribe();
      window.removeEventListener('pm:consent-changed', onConsent);
      setAnalyticsDemo(false);
    };
  }, []);

  return null;
}
