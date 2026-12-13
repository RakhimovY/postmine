


import { cronAuth } from '@/lib/cron/auth';
import { createAdminSupabase } from '@/lib/services/supabase';
import { purgeExpiredCircles } from '@/lib/x-circle/server/shares';

export const runtime = 'nodejs';
export const maxDuration = 60;

export async function GET(request: Request): Promise<Response> {
  const denied = cronAuth(request);
  if (denied) return denied;
  const deleted = await purgeExpiredCircles(createAdminSupabase(), Date.now());
  return Response.json({ deleted }, { status: 200 });
}
