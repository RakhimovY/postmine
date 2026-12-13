import { z } from 'zod';
import { requireExtensionRequestUser } from '@/lib/auth/extension-server-auth';
import { resolveRepliesAccount } from '@/lib/replies/server';
import { clearRepliesAuthorSkips, skipRepliesAuthor } from '@/lib/replies/store';
import { createAdminSupabase } from '@/lib/services/supabase';
import { logError } from '@/lib/log';

const schema = z.object({ authorId: z.string().regex(/^\d{1,20}$/) }).strict();

export async function POST(request: Request): Promise<Response> {
  const auth = await requireExtensionRequestUser(request);
  if (auth.response) return auth.response;
  const parsed = schema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return Response.json({ error: 'invalid_body' }, { status: 400 });
  try {
    const resolution = await resolveRepliesAccount(auth.user);
    if (resolution.kind !== 'connected' || resolution.account.userId !== auth.user.id) {
      return Response.json({ error: 'reply_account_unavailable' }, { status: 409 });
    }
    const skippedAuthorCount = await skipRepliesAuthor(createAdminSupabase(), resolution.account, parsed.data.authorId);
    return Response.json({ skippedAuthorCount });
  } catch (error) {
    logError('replies-skips', 'skip_failed', error);
    return Response.json({ error: 'skips_unavailable' }, { status: 503 });
  }
}

export async function DELETE(request: Request): Promise<Response> {
  const auth = await requireExtensionRequestUser(request);
  if (auth.response) return auth.response;
  try {
    const resolution = await resolveRepliesAccount(auth.user);
    if (resolution.kind !== 'connected' || resolution.account.userId !== auth.user.id) {
      return Response.json({ error: 'reply_account_unavailable' }, { status: 409 });
    }
    await clearRepliesAuthorSkips(createAdminSupabase(), resolution.account);
    return Response.json({ skippedAuthorCount: 0 });
  } catch (error) {
    logError('replies-skips', 'clear_failed', error);
    return Response.json({ error: 'skips_unavailable' }, { status: 503 });
  }
}
