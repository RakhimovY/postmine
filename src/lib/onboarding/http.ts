import 'server-only';
import { createAdminSupabase } from '@/lib/services/supabase';
import { generalAiReady } from '@/lib/selfhost-jobs';
import { FactOperationFailure } from '@/lib/facts/operations';
import { WorkspaceNotFoundError } from '@/lib/projects/mutations';
import { ProjectNotFoundError } from '@/lib/projects/resolve';
import { authenticatedScope, completeOnboarding, resolveOnboardingScope, saveProfile, selectCreators, startOnboarding } from './server';
import { mutate, readStatus } from './store';
import { searchCreators, suggestions } from './creators';
import { OnboardingError, profileSchema, selectionSchema, startSchema, swipeSchema } from './types';
import { requireExtensionRequestUser } from '@/lib/auth/extension-server-auth';
import { isOnboardingGateError } from './completion';
import { after } from 'next/server';
import { runDailyBatch, startDailyBatch } from '@/lib/post-studio/daily';
import { afterTask } from '@/lib/telemetry/after-task';

export type Endpoint = 'status' | 'start' | 'swipes' | 'profile' | 'creators' | 'creator-search' | 'complete';
const NO_STORE = { 'Cache-Control': 'private, no-store' };
/** Context names its active project on the creator reads; onboarding's own calls keep the default project. */
function activeProjectId(endpoint: Endpoint, request?: Request) {
  if (!request || request.method === 'POST' || (endpoint !== 'creators' && endpoint !== 'creator-search')) return undefined;
  return new URL(request.url).searchParams.get('projectId') ?? undefined;
}
/** Shared mapping for cookie and bearer callers; the bearer caller alone adds no-store. */
function failure(error: unknown, headers?: HeadersInit) {
  if (error instanceof OnboardingError) return Response.json({ error: error.code }, { status: error.status, headers });
  if (error instanceof FactOperationFailure) return Response.json({ error: error.code }, { status: error.code === 'storage_error' ? 503 : 409, headers });
  return Response.json({ error: 'storage_unavailable' }, { status: 503, headers });
}
/** The verifier owns identity and the onboarding gate; this branch only reads the owner's status. */
async function bearerStatus(request: Request) {
  const auth = await requireExtensionRequestUser(request);
  if (!auth.user) return auth.response!;
  try {
    return Response.json(await readStatus(createAdminSupabase(), await resolveOnboardingScope(auth.user.id)), { headers: NO_STORE });
  } catch (error) {
    if (isOnboardingGateError(error)) return Response.json({ error: 'onboarding_required' }, { status: 403, headers: NO_STORE });
    return failure(error, NO_STORE);
  }
}
export async function onboardingRequest(endpoint: Endpoint, request?: Request) {
  if (endpoint === 'status' && request?.headers.has('authorization')) return bearerStatus(request);
  try {
    const projectId = activeProjectId(endpoint, request);
    const scope = await authenticatedScope(projectId).catch((error: unknown) => {
      if (projectId && (error instanceof ProjectNotFoundError || error instanceof WorkspaceNotFoundError)) throw new OnboardingError('project_not_found', 404);
      throw error;
    });
    const admin = createAdminSupabase();
    if (endpoint === 'status') return Response.json(await readStatus(admin, scope));
    if (endpoint === 'creators' && request?.method !== 'POST') return Response.json(await suggestions(admin, scope, await readStatus(admin, scope)));
    if (endpoint === 'creator-search') {
      const query = new URL(request!.url).searchParams.get('q')?.normalize('NFKC').trim();
      if (!query) return Response.json({ error: 'invalid_query' }, { status: 400 });
      const state = await readStatus(admin, scope);
      if (!state.started) throw new OnboardingError('not_started', 409);
      return Response.json(await searchCreators(admin, scope, query));
    }
    const rawBody = await request?.text().catch(() => null);
    let body: unknown = {};
    try { body = rawBody ? JSON.parse(rawBody) : rawBody === null ? null : {}; } catch { body = null; }
    if (endpoint === 'start') {
      const parsed = startSchema.safeParse(body);
      if (!parsed.success) return Response.json({ error: 'invalid_body' }, { status: 400 });
      return Response.json(await startOnboarding(admin, scope, parsed.data), { status: 202 });
    }
    if (endpoint === 'complete') {
      if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).length) return Response.json({ error: 'invalid_body' }, { status: 400 });
      const status = await completeOnboarding(admin, scope);
       
      if (generalAiReady()) after(afterTask('post-studio', 'daily_after_onboarding', async () => {
        const { run } = await startDailyBatch({ userId: scope.userId, workspaceId: scope.workspaceId, projectId: scope.projectId }, null);
        if (run) await runDailyBatch(run);
      }));
      return Response.json(status, { status: 202 });
    }
    if (endpoint === 'swipes') {
      const parsed = swipeSchema.safeParse(body);
      if (!parsed.success) return Response.json({ error: 'invalid_body' }, { status: 400 });
      await mutate(admin, scope, 'swipe', parsed.data);
      return Response.json(await readStatus(admin, scope));
    }
    if (endpoint === 'profile') {
      const parsed = profileSchema.safeParse(body);
      if (!parsed.success) return Response.json({ error: 'invalid_profile' }, { status: 400 });
      return Response.json(await saveProfile(admin, scope, parsed.data));
    }
    const parsed = selectionSchema.safeParse(body);
    if (!parsed.success) return Response.json({ error: 'invalid_body' }, { status: 400 });
    return Response.json(await selectCreators(admin, scope, parsed.data.creatorIds));
  } catch (error) {
    return failure(error);
  }
}
