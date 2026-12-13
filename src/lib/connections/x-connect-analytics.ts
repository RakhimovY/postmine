import { trackServer } from '@/lib/analytics-server';
import type { OAuthFinishTrack } from './oauth-operation';

/**
 * The X connect callback's terminal outcome, server-side. Completed is `connect_platform`; every other
 * finish is `connect_platform_failed` with the finish code. No user id (auth_required) means no event.
 */
export const trackXConnectFinish: OAuthFinishTrack = (outcome, code, data) => {
  const userId = typeof data.user_id === 'string' ? data.user_id : null;
  if (!userId) return;
  if (outcome === 'completed') {
    void trackServer('connect_platform', { userId, props: { platform: 'x' } });
    return;
  }
  void trackServer('connect_platform_failed', { userId, props: { platform: 'x', error_code: code } });
};
