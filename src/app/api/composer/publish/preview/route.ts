import { z } from 'zod';
import { requireExtensionRequestUser } from '@/lib/auth/extension-server-auth';
import { resolveProject, ProjectNotFoundError } from '@/lib/projects/resolve';
import { WorkspaceNotFoundError } from '@/lib/projects/mutations';
import { buildComposerPublishPreview } from '@/lib/composer/publish-preview';

const schema = z.object({ projectId: z.string().uuid(), turnId: z.string().uuid() }).strict();
export async function POST(request: Request) {
  const auth = await requireExtensionRequestUser(request);
  if (auth.response) return auth.response;
  const parsed = schema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return Response.json({ error: 'invalid_body' }, { status: 400 });
  try {
    const project = await resolveProject(auth.user.id, parsed.data.projectId);
    return await buildComposerPublishPreview({ ...project, userId: auth.user.id, turnId: parsed.data.turnId, verifiedUser: auth.user });
  } catch (error) {
    const missing = error instanceof ProjectNotFoundError || error instanceof WorkspaceNotFoundError;
    return Response.json({ error: missing ? 'project_not_found' : 'publish_preview_unavailable' }, { status: missing ? 404 : 503 });
  }
}
