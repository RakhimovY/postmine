import { z } from 'zod';
import { requireExtensionRequestUser } from '@/lib/auth/extension-server-auth';
import { requirePermanentUser } from '@/lib/auth/permanent-user';
import { createAdminSupabase } from '@/lib/services/supabase';
import { resolveOwnedOnboardingScope } from '@/lib/onboarding/server';
import { OnboardingError } from '@/lib/onboarding/types';
import { inferInterests } from '@/lib/context-interests/infer';
import { transitionInterests } from '@/lib/context-interests/store';
import { labelsSchema } from '@/lib/context-interests/types';
import { rateLimitIdentifier, RateLimitedError, tooManyRequestsResponse } from '@/lib/rate-limit';
import { ProjectNotFoundError } from '@/lib/projects/resolve';
import { WorkspaceNotFoundError } from '@/lib/projects/mutations';

export const maxDuration = 300;
const bodySchema = z.union([
  z.object({ projectId: z.string().uuid(), action: z.literal('save'), labels: labelsSchema }).strict(),
  z.object({ projectId: z.string().uuid(), action: z.enum(['initialize', 'refresh']) }).strict(),
]);
export async function POST(request: Request): Promise<Response> {
  const auth = request.headers.has('authorization') ? await requireExtensionRequestUser(request) : await requirePermanentUser();
  if (auth.response) return auth.response;
  const body = bodySchema.safeParse(await request.json().catch(() => null));
  if (!body.success) return Response.json({ error: 'invalid_body' }, { status: 400 });
  try {
    const scope = await resolveOwnedOnboardingScope(auth.user.id, body.data.projectId);
    const admin = createAdminSupabase();
    const result = body.data.action === 'save'
      ? await transitionInterests(admin, scope, 'save', { labels: body.data.labels })
      : await inferInterests(admin, scope, rateLimitIdentifier(request, auth.user.id), body.data.action === 'refresh');
    return Response.json(result, { headers: { 'Cache-Control': 'private, no-store' } });
  } catch (error) {
    if (error instanceof RateLimitedError) return tooManyRequestsResponse(error.result);
    if (error instanceof ProjectNotFoundError || error instanceof WorkspaceNotFoundError) {
      return Response.json({ error: 'not_found' }, { status: 404 });
    }
    const code = error instanceof OnboardingError ? error.code : 'interests_unavailable';
    return Response.json({ error: code }, { status: error instanceof OnboardingError ? error.status : 503 });
  }
}
