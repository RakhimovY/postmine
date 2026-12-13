import { ProjectNotFoundError, resolveProject } from '@/lib/projects/resolve';
import { WorkspaceNotFoundError } from '@/lib/projects/mutations';
import { postManualSaveRequestSchema, savePostManualRevision } from '@/lib/composer/manual-save';
import { resolveExtensionRequestAuth } from '@/lib/auth/extension-server-auth';
import { logError } from '@/lib/log';

export async function POST(request: Request): Promise<Response> {
  const { user, response: authResponse } = await resolveExtensionRequestAuth(request);
  if (authResponse) return authResponse;
  if (!user) return Response.json({ error: 'unauthorized' }, { status: 401 });

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return Response.json({ error: 'invalid_manual_save' }, { status: 400 });
  }
  const parsed = postManualSaveRequestSchema.safeParse(body);
  if (!parsed.success) return Response.json({ error: 'invalid_manual_save' }, { status: 400 });

  try {
    const project = await resolveProject(user.id, parsed.data.project);
    const result = await savePostManualRevision({
      userId: user.id,
      workspaceId: project.workspaceId,
      projectId: project.projectId,
      conversationId: parsed.data.conversationId,
      postId: parsed.data.postId,
      expectedDraftRevision: parsed.data.expectedDraftRevision,
      text: parsed.data.text,
    });
    if (result.outcome === 'not_found') {
      return Response.json({ error: 'post_not_found' }, { status: 404 });
    }
    if (result.outcome === 'post_not_editable') {
      return Response.json({ error: 'post_not_editable', currentText: result.currentText }, { status: 409 });
    }
    if (result.outcome === 'draft_snapshot_changed') {
      return Response.json({
        error: 'draft_snapshot_changed',
        currentText: result.currentText,
        revision: result.revision,
      }, { status: 409 });
    }
    return Response.json({
      turnId: result.turnId,
      postId: result.postId,
      revision: result.revision,
      text: result.text,
    });
  } catch (error) {
    if (error instanceof ProjectNotFoundError || error instanceof WorkspaceNotFoundError) {
      return Response.json({ error: 'post_not_found' }, { status: 404 });
    }
    logError('manual-save', 'save_failed', error);
    return Response.json({ error: 'manual_save_unavailable' }, { status: 503 });
  }
}
