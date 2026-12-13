import { after } from 'next/server';
import { z } from 'zod';
import { requireExtensionRequestUser } from '@/lib/auth/extension-server-auth';
import { requirePermanentUser } from '@/lib/auth/permanent-user';
import { createAdminSupabase } from '@/lib/services/supabase';
import { ProjectNotFoundError, resolveOwnedProject } from '@/lib/projects/resolve';
import { WorkspaceNotFoundError } from '@/lib/projects/mutations';
import { readStyleGuide, saveStyleGuide, styleGuideWriteSchema } from '@/lib/tone/style-guide';
import { prepareToneProfileFromX } from '@/lib/tone/writer';
import { logError } from '@/lib/log';
import { afterTask } from '@/lib/telemetry/after-task';

 
export const maxDuration = 90;
const NO_STORE = { 'Cache-Control': 'private, no-store' };
const patchSchema = styleGuideWriteSchema.extend({ projectId: z.string().uuid() });
const regenerateSchema = z.object({ projectId: z.string().uuid(), overwrite: z.boolean() }).strict();

async function ownedWorkspace(request: Request, projectId: string): Promise<{ workspaceId: string } | Response> {
  const auth = request.headers.has('authorization') ? await requireExtensionRequestUser(request) : await requirePermanentUser();
  if (auth.response) return auth.response;
  try {
    return await resolveOwnedProject(auth.user.id, projectId);
  } catch (cause) {
    if (cause instanceof ProjectNotFoundError || cause instanceof WorkspaceNotFoundError) {
      return Response.json({ error: 'not_found' }, { status: 404, headers: NO_STORE });
    }
    throw cause;
  }
}

/** Owner-only Style Guide read; `regenerating` lets the client poll an accepted Re-generate. */
export async function GET(request: Request): Promise<Response> {
  try {
    const owned = await ownedWorkspace(request, new URL(request.url).searchParams.get('projectId') ?? '');
    if (owned instanceof Response) return owned;
    return Response.json(await readStyleGuide(createAdminSupabase(), owned.workspaceId), { headers: NO_STORE });
  } catch (error) {
    logError('style-guide', 'read_failed', error);
    return Response.json({ error: 'style_guide_unavailable' }, { status: 503, headers: NO_STORE });
  }
}

 
export async function PATCH(request: Request): Promise<Response> {
  const body = patchSchema.safeParse(await request.json().catch(() => null));
  if (!body.success) return Response.json({ error: 'invalid_body' }, { status: 400, headers: NO_STORE });
  try {
    const { projectId, ...write } = body.data;
    const owned = await ownedWorkspace(request, projectId);
    if (owned instanceof Response) return owned;
    return Response.json({ results: await saveStyleGuide(createAdminSupabase(), owned.workspaceId, write) }, { headers: NO_STORE });
  } catch (error) {
    logError('style-guide', 'write_failed', error);
    return Response.json({ error: 'style_guide_unavailable' }, { status: 503, headers: NO_STORE });
  }
}

/** Explicit Re-generate: claim synchronously; only accepted work runs after the response. */
export async function POST(request: Request): Promise<Response> {
  const body = regenerateSchema.safeParse(await request.json().catch(() => null));
  if (!body.success) return Response.json({ error: 'invalid_body' }, { status: 400, headers: NO_STORE });
  try {
    const owned = await ownedWorkspace(request, body.data.projectId);
    if (owned instanceof Response) return owned;
    const attempt = await prepareToneProfileFromX({ workspaceId: owned.workspaceId, regenerate: { overwrite: body.data.overwrite } });
    if (attempt === 'skipped') return Response.json({ error: 'regenerate_unavailable' }, { status: 409, headers: NO_STORE });
    if (attempt === 'deferred') return Response.json({ error: 'style_guide_unavailable' }, { status: 503, headers: NO_STORE });
    after(afterTask('style-guide', 'regenerate_run_failed', async () => { await attempt.run(); }));
    return Response.json(await readStyleGuide(createAdminSupabase(), owned.workspaceId), { status: 202, headers: NO_STORE });
  } catch (error) {
    logError('style-guide', 'regenerate_failed', error);
    return Response.json({ error: 'style_guide_unavailable' }, { status: 503, headers: NO_STORE });
  }
}
