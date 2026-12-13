import { resolveComposerScope, type ComposerScopeResolution } from '@/app/api/composer/drafts/_lib';
import { requireExtensionRequestUser } from '@/lib/auth/extension-server-auth';
import { ProjectNotFoundError, resolveOwnedProject } from '@/lib/projects/resolve';

/** A Bearer queue request names its project (`projectId`), ownership-validated; the website cookie path keeps the active project. */
export async function resolveQueueScope(request: Request): Promise<ComposerScopeResolution> {
  if (!request.headers.has('authorization')) return resolveComposerScope(request);
  const auth = await requireExtensionRequestUser(request);
  if (auth.response) return { response: auth.response };
  try {
    const project = await resolveOwnedProject(auth.user.id, new URL(request.url).searchParams.get('projectId') ?? '');
    return { scope: { userId: auth.user.id, ...project }, user: auth.user };
  } catch (error) {
    if (error instanceof ProjectNotFoundError) return { response: Response.json({ error: 'not_found' }, { status: 404 }) };
    throw error;
  }
}
