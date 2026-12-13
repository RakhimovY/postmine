


import { z } from 'zod';

import { resolveRepliesAccount } from '@/lib/replies/server';
import { requireExtensionRequestUser } from '@/lib/auth/extension-server-auth';
import * as store from '@/lib/replies/store';
import { createAdminSupabase } from '@/lib/services/supabase';

const schema = z.object({
  targetPostId: z.string().regex(/^\d{1,20}$/),
  dismissed: z.boolean(),
}).strict();

export async function POST(request: Request): Promise<Response> {
  const auth = request.headers.has('authorization') ? await requireExtensionRequestUser(request) : null;
  if (auth?.response) return auth.response;
  const resolution = await resolveRepliesAccount(auth?.user);
  if (resolution.kind === 'unauthorized') {
    return Response.json({ error: 'unauthorized' }, { status: 401 });
  }
  if (resolution.kind !== 'connected') {
    return Response.json({ error: resolution.kind }, { status: 403 });
  }

  const parsed = schema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return Response.json({ error: 'invalid_body' }, { status: 400 });

  const admin = createAdminSupabase();
  const s = {
    workspaceId: resolution.account.workspaceId,
    userId: resolution.account.userId,
    xAccountId: resolution.account.xAccountId,
  };

  const targets = await store.selectInboxTargets(admin, s, ['mine', 'other']);
  const target = targets.find((candidate) => candidate.x_post_id === parsed.data.targetPostId);
  if (!target) return Response.json({ error: 'unknown_target' }, { status: 404 });
   
  // a target dismissed while blocked/unverified must stay clearable after its eligibility
  // resolves to allowed, or the UI would offer an Undo that can never succeed.
  if (parsed.data.dismissed && target.eligibility === 'allowed') {
    return Response.json({ error: 'native_send_target' }, { status: 409 });
  }

  // Review F15: a write that could not persist is never a success - the UI seam rolls the
  // optimistic patch back on the non-2xx (settled failure: exact flag and count restored).
  const outcome = await store.setTargetDismissal(admin, s, target.x_post_id, parsed.data.dismissed);
  if (outcome === 'unavailable') {
    return Response.json({ error: 'dismissal_unavailable' }, { status: 503 });
  }
  return Response.json({ ok: true, dismissed: parsed.data.dismissed });
}
