/**
 * DELETE /api/connections/[id]
 *
 * Disconnect a social account (soft delete):
 *   1. Auth check (401 if missing).
 *   2. Ownership check: account's workspace must be owned by the caller (403 if not).
 *   3. SET social_accounts.disconnected_at = now() WHERE id=? AND disconnected_at IS NULL.
 *   4. UPDATE post_targets SET status='skipped', error_code='account_disconnected'
 *      WHERE account_id=? AND status='queued'.
 *
 * Returns { ok: true, accountsUpdated: number, targetsSkipped: number }.
 */

import { resolveServerAuth } from '@/lib/services/supabase-server';
import { disconnectAccount, DisconnectOwnershipError } from '@/lib/connections/disconnect';
import { trackServer } from '@/lib/analytics-server';

export async function DELETE(
  _request: Request,
  { params }: { params: Promise<{ id: string }> },
): Promise<Response> {
  const { id } = await params;

  // Auth
  const { user } = await resolveServerAuth();
  if (!user) {
    return Response.json({ error: 'unauthorized' }, { status: 401 });
  }

  try {
    const result = await disconnectAccount(user.id, id);
    void trackServer('disconnect_platform', {
      userId: user.id,
      props: { accounts_updated: result.accountsUpdated, targets_skipped: result.targetsSkipped },
    });
    return Response.json({ ok: true, ...result });
  } catch (err) {
    if (err instanceof DisconnectOwnershipError) {
      return Response.json({ error: 'Forbidden' }, { status: 403 });
    }
    console.error('[connections/[id]] disconnectAccount error:', err);
    return Response.json({ error: 'Internal error' }, { status: 500 });
  }
}
