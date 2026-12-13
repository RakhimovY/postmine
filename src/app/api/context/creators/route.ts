import { z } from 'zod';
import { requireExtensionRequestUser } from '@/lib/auth/extension-server-auth';
import { requirePermanentUser } from '@/lib/auth/permanent-user';
import { editContextCreators, resolveOwnedOnboardingScope } from '@/lib/onboarding/server';
import { OnboardingError } from '@/lib/onboarding/types';
import { ProjectNotFoundError } from '@/lib/projects/resolve';
import { WorkspaceNotFoundError } from '@/lib/projects/mutations';
import { createAdminSupabase } from '@/lib/services/supabase';
import { logError } from '@/lib/log';

/** Creator analysis runs in after(), as in onboarding completion. */
export const maxDuration = 300;
const NO_STORE = { 'Cache-Control': 'private, no-store' };
const bodySchema = z.union([
  z.object({ projectId: z.string().uuid(), add: z.string().trim().regex(/^@?[A-Za-z0-9_]{1,15}$/) }).strict(),
  z.object({ projectId: z.string().uuid(), remove: z.string().min(1) }).strict(),
]);

 
export async function POST(request: Request): Promise<Response> {
  const auth = request.headers.has('authorization') ? await requireExtensionRequestUser(request) : await requirePermanentUser();
  if (auth.response) return auth.response;
  const body = bodySchema.safeParse(await request.json().catch(() => null));
  if (!body.success) return Response.json({ error: 'invalid_body' }, { status: 400, headers: NO_STORE });
  try {
    const { projectId, ...change } = body.data;
    const scope = await resolveOwnedOnboardingScope(auth.user.id, projectId);
    await editContextCreators(createAdminSupabase(), scope, change);
    return Response.json({ ok: true }, { headers: NO_STORE });
  } catch (error) {
    if (error instanceof ProjectNotFoundError || error instanceof WorkspaceNotFoundError) {
      return Response.json({ error: 'not_found' }, { status: 404, headers: NO_STORE });
    }
    if (error instanceof OnboardingError) return Response.json({ error: error.code }, { status: error.status, headers: NO_STORE });
    logError('context-creators', 'edit_failed', error);
    return Response.json({ error: 'storage_unavailable' }, { status: 503, headers: NO_STORE });
  }
}
