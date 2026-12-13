import { z } from 'zod';
import { resolveExtensionRequestAuth } from '@/lib/auth/extension-server-auth';
import { resolveProject, ProjectNotFoundError } from '@/lib/projects/resolve';
import { WorkspaceNotFoundError } from '@/lib/projects/mutations';
import { postLinkErrorMessage } from '@/lib/post-link';
import { PostLinkError, readPostLink, setPostLinkIncluded } from '@/lib/services/post-link';

const address = z.object({
  projectId: z.string().uuid(),
  conversationId: z.string().uuid(),
  postId: z.string().uuid(),
  revision: z.number().int().nonnegative(),
});
const requestSchema = z.discriminatedUnion('action', [
  

  address.partial({ revision: true }).extend({
    action: z.literal('read'),
    unpinned: z.literal(true).optional(),
  }).strict().refine((body) => body.revision !== undefined || body.unpinned === true, 'revision required'),
  address.extend({
    action: z.literal('set'),
    linkRevision: z.number().int().nonnegative(),
    included: z.boolean(),
  }).strict(),
]);

export async function POST(request: Request) {
  const { user, response: authResponse } = await resolveExtensionRequestAuth(request);
  if (authResponse) return authResponse;
  if (!user) return Response.json({ error: 'unauthorized' }, { status: 401 });

  const parsed = requestSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    return Response.json(
      { error: 'invalid_link_request', message: 'The Post link request is invalid.' },
      { status: 400 },
    );
  }

  try {
    const body = parsed.data;
    const scope = { ...await resolveProject(user.id, body.projectId), userId: user.id };
    const link = body.action === 'set'
      ? await setPostLinkIncluded(scope, body, body.linkRevision, body.included)
      : await readPostLink(scope, body);
    return Response.json(link, { headers: { 'Cache-Control': 'private, no-store' } });
  } catch (error) {
    const projectMissing = error instanceof ProjectNotFoundError || error instanceof WorkspaceNotFoundError;
    const code = projectMissing
      ? 'link_not_found'
      : error instanceof PostLinkError
        ? error.code
        : 'link_storage_unavailable';
    const status = code === 'link_not_found' ? 404 : code === 'link_storage_unavailable' ? 503 : 409;
    return Response.json(
      { error: code, message: postLinkErrorMessage(code) },
      { status, headers: { 'Cache-Control': 'private, no-store' } },
    );
  }
}
