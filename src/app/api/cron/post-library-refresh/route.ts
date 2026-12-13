import { cronAuth } from '@/lib/cron/auth';
import { runPostLibraryTopUp } from '@/lib/post-library/collect';

export const runtime = 'nodejs';
export const maxDuration = 300;

 
export async function GET(request: Request): Promise<Response> {
  const denied = cronAuth(request);
  if (denied) return denied;
  const summary = await runPostLibraryTopUp(Date.now() + 240_000);
  return Response.json(summary);
}
