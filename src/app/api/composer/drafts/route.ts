/**
 * GET  /api/composer/drafts?tab=drafts|scheduled|sent|failed&cursor= - entries + counts + cursor.
 * POST /api/composer/drafts - create a draft entry (an empty part is a valid draft).
 */

import { z } from 'zod';

import { COMPOSER_LIST_PAGE, COMPOSER_TABS, createEntryRequestSchema } from '@/lib/composer-drafts/contract';
import { createEntryResult, listEntries } from '@/lib/composer-drafts/service';
import { trackServer } from '@/lib/analytics-server';
import { resolveSessionXScope } from '@/lib/x-analytics/session-scope';
import { composerErrorResponse, parseBody, resolveComposerScope } from './_lib';

const listQuerySchema = z.object({
  tab: z.enum(COMPOSER_TABS),
  cursor: z.string().min(1).nullable(),
   
  limit: z.coerce.number().int().min(1).max(100),
}).strict();

export async function GET(request: Request): Promise<Response> {
  const owner = await resolveComposerScope(request);
  if (owner.response) return owner.response;
  const url = new URL(request.url);
  const query = listQuerySchema.safeParse({
    tab: url.searchParams.get('tab'),
    cursor: url.searchParams.get('cursor'),
    limit: url.searchParams.get('limit') ?? COMPOSER_LIST_PAGE,
  });
  if (!query.success) return Response.json({ error: 'invalid_body' }, { status: 400 });
  try {
    // Posted entries carry the stored X counters of the connected account, only when that account is in this composer workspace.
    const session = query.data.tab === 'sent' ? await resolveSessionXScope(owner.user) : null;
    const xScope = session?.kind === 'ok' && session.scope.workspaceId === owner.scope.workspaceId ? session.scope : null;
    return Response.json(await listEntries(owner.scope, query.data.tab, query.data.cursor, xScope, query.data.limit), {
      headers: { 'Cache-Control': 'private, no-store' },
    });
  } catch (error) {
    return composerErrorResponse(error);
  }
}

export async function POST(request: Request): Promise<Response> {
  const owner = await resolveComposerScope(request);
  if (owner.response) return owner.response;
  const body = await parseBody(request, createEntryRequestSchema);
  if (body.response) return body.response;
  try {
    const { entry, created } = await createEntryResult(owner.scope, body.data);
    if (created) void trackServer('compose_post', {
      userId: owner.user.id,
      props: { has_media: body.data.parts.some((part) => part.photos.length > 0 || part.gif !== null) },
    });
    return Response.json(entry, { status: 201 });
  } catch (error) {
    return composerErrorResponse(error);
  }
}
