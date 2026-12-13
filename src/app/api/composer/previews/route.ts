import { z } from 'zod';
import { resolveServerAuth } from '@/lib/services/supabase-server';
import { resolveActiveProject } from '@/lib/projects/active-server';
import { ProjectNotFoundError } from '@/lib/projects/resolve';
import { WorkspaceNotFoundError } from '@/lib/projects/mutations';
import { readComposerAssetPreviews } from '@/lib/services/post-images';

/** F1b: the composer list's photo previews for one page of entries. Owner-scoped per asset; no X call. */
const requestSchema = z.object({ assetIds: z.array(z.string().uuid()).max(200) }).strict();

export async function POST(request: Request) {
  const { user } = await resolveServerAuth();
  if (!user) return Response.json({ error: 'unauthorized' }, { status: 401 });
  const parsed = requestSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return Response.json({ error: 'invalid_preview_request' }, { status: 400 });
  try {
    const scope = { ...await resolveActiveProject(user.id), userId: user.id };
    const previews = await readComposerAssetPreviews(scope, parsed.data.assetIds);
    return Response.json({ previews }, { headers: { 'Cache-Control': 'private, no-store' } });
  } catch (error) {
    const notFound = error instanceof ProjectNotFoundError || error instanceof WorkspaceNotFoundError;
    return Response.json({ error: notFound ? 'preview_scope_not_found' : 'image_storage_unavailable' }, { status: notFound ? 404 : 503, headers: { 'Cache-Control': 'private, no-store' } });
  }
}
