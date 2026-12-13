import { z } from 'zod';
import { requireExtensionRequestUser } from '@/lib/auth/extension-server-auth';
import { resolveRepliesAccount } from '@/lib/replies/server';
import { selectInboxTargets, selectPostRows, selectResponseEvidence, selectReplyExclusions } from '@/lib/replies/store';
import { createAdminSupabase } from '@/lib/services/supabase';
import { selectOwnReplyTargets } from '@/lib/composer/reply-conversation';
import { logError } from '@/lib/log';

const schema = z.object({ postIds: z.array(z.string().regex(/^\d{1,20}$/)).min(1).max(100) }).strict();

export async function POST(request: Request): Promise<Response> {
  const auth = await requireExtensionRequestUser(request);
  if (auth.response) return auth.response;
  const parsed = schema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return Response.json({ error: 'invalid_body' }, { status: 400 });
  const eligibility: Record<string, 'native' | 'intent'> = Object.fromEntries(parsed.data.postIds.map((id) => [id, 'intent']));
  try {
    const resolution = await resolveRepliesAccount(auth.user);
    if (resolution.kind !== 'connected' || resolution.account.userId !== auth.user.id) return Response.json({ eligibility });
    const admin = createAdminSupabase();
    const [targets, posts, evidence, held] = await Promise.all([
      selectInboxTargets(admin, resolution.account, ['mine', 'other', 'unresolved'], parsed.data.postIds),
      selectPostRows(admin, resolution.account, parsed.data.postIds),
      selectResponseEvidence(admin, resolution.account),
      selectReplyExclusions(admin, resolution.account, parsed.data.postIds),
    ]);
    const answered = new Set(evidence.filter((row) => row.state === 'confirmed').map((row) => row.target_post_id));
    for (const target of targets) {
      if (target.eligibility === 'allowed' && posts.get(target.x_post_id)?.availability === 'available'
        && !answered.has(target.x_post_id) && !held.has(target.x_post_id)) eligibility[target.x_post_id] = 'native';
    }
    const inboxIds = new Set(targets.map((target) => target.x_post_id));
    const candidates = [...new Set(parsed.data.postIds)].filter((id) => !inboxIds.has(id));
    if (candidates.length) {
      // An unreadable own-post source never widens native eligibility.
      try {
        const own = await selectOwnReplyTargets(admin, resolution.account, candidates);
        for (const id of own) if (!held.has(id)) eligibility[id] = 'native';
      } catch { /* own-post candidates remain intent */ }
    }
    return Response.json({ eligibility });
  } catch (error) {
    logError('replies-eligibility', 'read_failed', error);
    return Response.json({ error: 'eligibility_unavailable' }, { status: 503 });
  }
}
