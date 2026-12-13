import { z } from 'zod';

import { logEvent } from '@/lib/log';
import { resolveServerAuth } from '@/lib/services/supabase-server';
import { requireExtensionRequestUser } from '@/lib/auth/extension-server-auth';

const timingSchema = z.object({
  event: z.enum(['first_card', 'first_sync_dispatch']),
  durationMs: z.number().int().min(0).max(86_400_000),
}).strict();

export async function POST(request: Request): Promise<Response> {
  const auth = request.headers.has('authorization') ? await requireExtensionRequestUser(request) : null;
  if (auth?.response) return auth.response;
  const user = auth?.user ?? (await resolveServerAuth()).user;
  if (!user) return Response.json({ error: 'unauthorized' }, { status: 401 });
  const parsed = timingSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return Response.json({ error: 'invalid_body' }, { status: 400 });
  logEvent('replies', 'client_timing', parsed.data);
  return new Response(null, { status: 204 });
}
