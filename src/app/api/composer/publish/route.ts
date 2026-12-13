import { randomUUID } from 'node:crypto';
import { z } from 'zod';

import { requireExtensionRequestUser } from '@/lib/auth/extension-server-auth';
import { publishComposerDraft } from '@/lib/composer/publish';
import { logError, logEvent, logWarn } from '@/lib/log';
import { recordPostMineXPublication } from '@/lib/composer/publication-state';
import { resolveProject, ProjectNotFoundError } from '@/lib/projects/resolve';
import { WorkspaceNotFoundError } from '@/lib/projects/mutations';

export const maxDuration = 120;

const bodySchema = z.object({
  turnId: z.string().uuid(),
  projectId: z.string().uuid(),
  previewId: z.string().uuid(),
}).strict();

export async function POST(request: Request): Promise<Response> {
  const startedAt = Date.now();
  const operationId = z.string().uuid().safeParse(request.headers.get('x-publish-operation-id')).data ?? randomUUID();
  const terminal = (
    httpStatus: number,
    outcome: string,
    code?: string,
    ids?: { projectId: string; turnId: string },
  ) => {
    const data = {
      operationId,
      httpStatus,
      durationMs: Date.now() - startedAt,
      outcome,
      code,
      ...ids,
    };
    if (httpStatus < 400 && outcome === 'published') logEvent('publish', 'route_outcome', data);
    else logWarn('publish', 'route_outcome', data);
  };
  logEvent('publish', 'route_request', { operationId });

  try {
    const auth = await requireExtensionRequestUser(request);
    if (auth.response) {
      terminal(auth.response.status, 'rejected', 'authentication_required');
      return auth.response;
    }

    const parsed = bodySchema.safeParse(await request.json().catch(() => null));
    if (!parsed.success) {
      terminal(400, 'rejected', 'invalid_body');
      return Response.json({ error: 'invalid_body' }, { status: 400 });
    }
    const ids = { projectId: parsed.data.projectId, turnId: parsed.data.turnId };

    let project;
    try { project = await resolveProject(auth.user.id, parsed.data.projectId); }
    catch (error) {
      if (error instanceof WorkspaceNotFoundError || error instanceof ProjectNotFoundError) {
        terminal(404, 'rejected', 'project_not_found', ids);
        return Response.json({ error: 'project_not_found' }, { status: 404 });
      }
      throw error;
    }

    const result = await publishComposerDraft({
      ...project,
      userId: auth.user.id,
      turnId: parsed.data.turnId,
      previewId: parsed.data.previewId,
    });
    if (result.status === 'draft_not_found') {
      terminal(404, 'failed', 'draft_not_found', ids);
      return Response.json({ error: 'draft_not_found' }, { status: 404 });
    }
    if (result.status === 'reply_only') {
      terminal(400, 'failed', 'reply_only', ids);
      return Response.json({ error: 'reply_only' }, { status: 400 });
    }
    if (result.status === 'in_progress') {
      terminal(409, 'in_progress', 'in_progress', ids);
      return Response.json({ status: 'failed', error: 'in_progress' }, { status: 409 });
    }
    if (result.status === 'published') {
      try {
        await recordPostMineXPublication({
          actorUserId: auth.user.id,
          ...project,
          assistantTurnId: parsed.data.turnId,
          publishedAt: result.publishedAt ?? new Date().toISOString(),
          publicationUrl: result.url,
          metrics: null,
        });
      } catch {
        terminal(200, 'partial', 'publication_state_write_failed', ids);
        return Response.json({ ...result, publicationState: 'partial' });
      }
    }
    terminal(200, result.status, result.status === 'failed' ? result.error : result.status, ids);
    return Response.json(result);
  } catch (error) {
    logError('publish', 'route_failed', error, {
      operationId,
      durationMs: Date.now() - startedAt,
    });
    throw error;
  }
}
