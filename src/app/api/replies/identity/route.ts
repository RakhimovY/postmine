


import { z } from 'zod';

import { hydrateVisibleIdentities } from '@/lib/replies/identity';
import { resolveRepliesAccount } from '@/lib/replies/server';
import { createXGateway } from '@/lib/x-gateway';
import { requireExtensionRequestUser } from '@/lib/auth/extension-server-auth';
import { createAdminSupabase } from '@/lib/services/supabase';

/** Two full inbox pages of rendered rows is the hard bound on one identity request. */
const MAX_RENDERED_POST_IDS = 60;

const schema = z.object({
  postIds: z.array(z.string().regex(/^\d{1,20}$/)).max(MAX_RENDERED_POST_IDS),
}).strict();

export async function POST(request: Request): Promise<Response> {
  const auth = request.headers.has('authorization') ? await requireExtensionRequestUser(request) : null;
  if (auth?.response) return auth.response;
  const resolution = await resolveRepliesAccount(auth?.user);
  if (resolution.kind === 'unauthorized') {
    return Response.json({ error: 'unauthorized' }, { status: 401 });
  }
  if (resolution.kind !== 'connected') {
    return Response.json({ error: resolution.kind, authors: {}, paused: false }, { status: 200 });
  }

  const parsed = schema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return Response.json({ error: 'invalid_body' }, { status: 400 });

  const admin = createAdminSupabase();
  const outcome = await hydrateVisibleIdentities(
    {
      admin,
      now: () => new Date(),
      usersLookup: createXGateway({ admin }).lookupUsers,
    },
    resolution.account,
    [...new Set(parsed.data.postIds)],
  );
  return Response.json({
    authors: Object.fromEntries([...outcome.authors.entries()].map(([authorId, author]) => [authorId, author])),
    paused: outcome.paused,
  });
}
