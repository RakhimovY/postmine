import { cronAuth } from '@/lib/cron/auth';
import { reconcileBillingPayments } from '@/lib/billing-sync';

export const runtime = 'nodejs';
export const maxDuration = 300;

export async function GET(request: Request): Promise<Response> {
  const denied = cronAuth(request);
  if (denied) return denied;
  return Response.json(await reconcileBillingPayments(), {
    headers: { 'Cache-Control': 'no-store' },
  });
}
