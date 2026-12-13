import { EndSessionForXReconnect } from '@/components/connections/end-session-for-x-reconnect';
import { readXConnectionView } from '@/lib/connections/x-connection-view';
import { isSelfHostOriginPair } from '@/lib/csp';
import type { Scope } from '@/lib/onboarding/types';
import { createAdminSupabase } from '@/lib/services/supabase';
import { readChoiceState } from '@/lib/x-gateway/read-choice';
import { LocalReadSourceDialog } from './local-read-source-dialog';

/** Website entry only. Keep the displayed handle and the revision on the same X ID. */
export async function localReadSourceGate({ userId, workspaceId }: Scope, isAnonymous: boolean) {
  if (!isSelfHostOriginPair() || isAnonymous) return null;
  try {
    const connection = await readXConnectionView(userId, workspaceId);
    if (connection?.reconnectRequired) return <EndSessionForXReconnect />;
    if (!connection?.externalUserId || !connection.username || connection.status === 'expired') return null;

    // The choice reader checks xAccountId again in its fresh owner/account query.
    const identity = { userId, workspaceId, xAccountId: connection.externalUserId };
    const { status, body } = await readChoiceState(createAdminSupabase(), identity);
    if (status === 409 && body && 'error' in body && body.error === 'connection_unavailable') return null;
    if (status === 200 && body && 'source' in body) {
      if (body.source !== null) return null;
      return <LocalReadSourceDialog key={body.revision} choice={{
        handle: connection.username, revision: body.revision, configured: body.sources.twitterapi.configured,
        officialConfigured: body.sources.official.configured,
      }} />;
    }
  } catch {
    // Unreadable or corrupt choices must never unlock the workspace.
  }
  return <LocalReadSourceDialog choice={null} />;
}
