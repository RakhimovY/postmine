

import { NextResponse } from 'next/server';
import { z } from 'zod';

import { logError, logEvent } from '@/lib/log';
import { createAdminSupabase, createServerSupabase } from '@/lib/services/supabase';
import { isSpendAdmin } from '@/lib/spend/admin-access';

const bodySchema = z.object({ id: z.uuid(), status: z.enum(['approved', 'rejected']) }).strict();

export async function POST(request: Request): Promise<Response> {
  const started = Date.now();
  const supabase = await createServerSupabase();
  const { data, error } = await supabase.auth.getUser();
  const user = data.user;
  if (error || !user || user.is_anonymous) return NextResponse.json({ error: 'unauthorized' }, { status: 401 });
  if (!isSpendAdmin(user.id, process.env.SPEND_ADMIN_USER_IDS)) return NextResponse.json({ error: 'not_found' }, { status: 404 });

  const parsed = bodySchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: 'invalid_body' }, { status: 400 });
  const { id, status } = parsed.data;

  const { error: updateError } = await createAdminSupabase()
    .from('post_library_samples')
    .update({ status, reviewed_at: new Date().toISOString() })
    .eq('id', id);
  if (updateError) {
    logError('post-library', 'review_failed', updateError, { surface: 'admin_library', sampleId: id, status, userId: user.id, durationMs: Date.now() - started });
    return NextResponse.json({ error: 'update_failed' }, { status: 500 });
  }
  logEvent('post-library', 'review', { surface: 'admin_library', result: 'ok', sampleId: id, status, userId: user.id, durationMs: Date.now() - started });
  return NextResponse.json({ ok: true });
}
