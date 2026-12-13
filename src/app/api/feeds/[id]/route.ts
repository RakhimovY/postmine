


import * as store from '@/lib/feeds/store';
import { resolveFeedsAccount } from '@/lib/feeds/account';
import { createAdminSupabase } from '@/lib/services/supabase';

type Context = { params: Promise<{ id: string }> };

async function resolveScope(request: Request): Promise<store.FeedScope | Response> {
  const account = await resolveFeedsAccount(request);
  if (account instanceof Response) return account;
  const { workspaceId, userId, xAccountId } = account;
  return { workspaceId, userId, xAccountId };
}

const notFound = (): Response => Response.json({ error: 'not_found' }, { status: 404 });

export async function PATCH(request: Request, { params }: Context): Promise<Response> {
  const scope = await resolveScope(request);
  if (scope instanceof Response) return scope;

  const parsed = store.updateFeedBodySchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return Response.json({ error: 'invalid_body' }, { status: 400 });

  const { id } = await params;
  const admin = createAdminSupabase();
  const current = await store.getFeed(admin, scope, id);
  if (!current) return notFound();
  if (parsed.data.keywords !== undefined && current.kind !== 'topic') {
    return Response.json({ error: 'invalid_body' }, { status: 400 });
  }

  const feed = await store.updateFeed(admin, scope, id, parsed.data);
  if (!feed) return notFound();
  return Response.json({ feed });
}

export async function DELETE(_request: Request, { params }: Context): Promise<Response> {
  const scope = await resolveScope(_request);
  if (scope instanceof Response) return scope;

  const { id } = await params;
  const deleted = await store.deleteFeed(createAdminSupabase(), scope, id);
  if (!deleted) return notFound();
  return new Response(null, { status: 204 });
}
