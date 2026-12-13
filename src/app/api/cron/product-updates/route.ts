


import { cronAuth } from '@/lib/cron/auth';
import { refreshAllProductUpdates } from '@/lib/products/read-site';

export const runtime = 'nodejs';
export const maxDuration = 300;

export async function GET(request: Request): Promise<Response> {
  const denied = cronAuth(request);
  if (denied) return denied;
  return Response.json(await refreshAllProductUpdates(Date.now() + 200_000));
}
