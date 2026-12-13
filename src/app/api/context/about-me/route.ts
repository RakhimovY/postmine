import { z } from 'zod';
import { requireExtensionRequestUser } from '@/lib/auth/extension-server-auth';
import { requirePermanentUser } from '@/lib/auth/permanent-user';
import { FactOperationFailure } from '@/lib/facts/operations';
import { resolveOwnedOnboardingScope, saveProfile } from '@/lib/onboarding/server';
import { OnboardingError, profileSchema } from '@/lib/onboarding/types';
import { ProjectNotFoundError } from '@/lib/projects/resolve';
import { WorkspaceNotFoundError } from '@/lib/projects/mutations';
import { createAdminSupabase } from '@/lib/services/supabase';
import { trackServer } from '@/lib/analytics-server';

const NO_STORE = { 'Cache-Control': 'private, no-store' };
const bodySchema = z.object({ projectId: z.string().uuid(), aboutMe: z.string() }).strict();

 
export async function POST(request: Request): Promise<Response> {
  const auth = request.headers.has('authorization') ? await requireExtensionRequestUser(request) : await requirePermanentUser();
  if (auth.response) return auth.response;
  const body = bodySchema.safeParse(await request.json().catch(() => null));
  if (!body.success) return Response.json({ error: 'invalid_body' }, { status: 400, headers: NO_STORE });
  const profile = profileSchema.safeParse({ aboutMe: body.data.aboutMe });
  if (!profile.success) return Response.json({ error: 'invalid_profile' }, { status: 400, headers: NO_STORE });
  try {
    const scope = await resolveOwnedOnboardingScope(auth.user.id, body.data.projectId);
    await saveProfile(createAdminSupabase(), scope, profile.data);
    void trackServer('about_me_confirmed', { userId: auth.user.id });
    return Response.json({ ok: true }, { headers: NO_STORE });
  } catch (error) {
    if (error instanceof ProjectNotFoundError || error instanceof WorkspaceNotFoundError) {
      return Response.json({ error: 'not_found' }, { status: 404, headers: NO_STORE });
    }
    if (error instanceof OnboardingError) return Response.json({ error: error.code }, { status: error.status, headers: NO_STORE });
    if (error instanceof FactOperationFailure) {
      return Response.json({ error: error.code }, { status: error.code === 'storage_error' ? 503 : 409, headers: NO_STORE });
    }
    return Response.json({ error: 'storage_unavailable' }, { status: 503, headers: NO_STORE });
  }
}
