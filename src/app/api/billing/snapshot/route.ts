import { requireExtensionRequestUser } from '@/lib/auth/extension-server-auth';
import { readBillingRow } from '@/lib/billing';
import { dashboardBillingSnapshot } from '@/lib/billing-snapshot';
import { logError } from '@/lib/log';

const NO_STORE = { 'Cache-Control': 'private, no-store' };

/** The owner's billing snapshot as the dashboard layout reads it (null when the owner has no billing row). */
export async function GET(request: Request): Promise<Response> {
  const auth = await requireExtensionRequestUser(request);
  if (auth.response) return auth.response;
  try {
    const billing = await dashboardBillingSnapshot(auth.user.id, await readBillingRow(auth.user.id));
    return Response.json(billing, { headers: NO_STORE });
  } catch (error) {
    logError('billing', 'snapshot_failed', error);
    return Response.json({ error: 'billing_unavailable' }, { status: 503, headers: NO_STORE });
  }
}
