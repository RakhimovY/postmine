import { requireExtensionRequestUser } from '@/lib/auth/extension-server-auth';
import { requirePermanentUser } from '@/lib/auth/permanent-user';
import { readAiContext } from '@/lib/ai-context/context';
import { ProjectNotFoundError, resolveOwnedProject } from '@/lib/projects/resolve';
import { WorkspaceNotFoundError } from '@/lib/projects/mutations';
import { logError } from '@/lib/log';

const NO_STORE = { 'Cache-Control': 'private, no-store' };
/** Owner-only persisted sections for Context UI. No account/context JSON, provider work or mutations. */
export async function GET(request: Request): Promise<Response> {
  const auth = request.headers.has('authorization') ? await requireExtensionRequestUser(request) : await requirePermanentUser();
  if (auth.response) return auth.response;
  try {
    const project = await resolveOwnedProject(auth.user.id, new URL(request.url).searchParams.get('projectId') ?? '');
    const context = await readAiContext({ userId: auth.user.id, ...project });
    return Response.json({ scope: project, sections: context.sections }, { headers: NO_STORE });
  } catch (cause) {
    if (cause instanceof ProjectNotFoundError || cause instanceof WorkspaceNotFoundError) {
      return Response.json({ error: 'not_found' }, { status: 404, headers: NO_STORE });
    }
    logError('context', 'read_failed', cause);
    return Response.json({ error: 'context_unavailable' }, { status: 503, headers: NO_STORE });
  }
}
