import { isXSendDisabled } from '@/lib/services/x-publish-mode';
import { z } from 'zod';
import { resolveExtensionRequestAuth } from '@/lib/auth/extension-server-auth';
import { resolveProject, ProjectNotFoundError } from '@/lib/projects/resolve';
import { WorkspaceNotFoundError } from '@/lib/projects/mutations';
import { ensureReplyConversation, ensureComposerConversation, saveComposerInput } from '@/lib/composer/conversations';
import { composerInputStateSchema } from '@/lib/composer/conversation-identity';

const identitySchema = z.object({
  forPublish: z.boolean().optional(),
  projectId: z.string().uuid(),
  conversationId: z.string().uuid().optional(),
  /** Opening Reply atomically resumes or creates the server-owned account/target binding. */
  replyTargetPostId: z.string().regex(/^\d{1,20}$/).optional(),
});
const saveSchema = identitySchema.extend({ conversationId: z.string().uuid(), inputRevision: z.number().int().nonnegative(), input: composerInputStateSchema }).strict();

async function handle(request: Request, save: boolean): Promise<Response> {
  const { user, response: authResponse } = await resolveExtensionRequestAuth(request);
  if (authResponse) return authResponse;
  if (!user) return Response.json({ error: 'unauthorized' }, { status: 401 });
  const body = await request.json().catch(() => null);
  const parsed = (save ? saveSchema : identitySchema).safeParse(body);
  if (!parsed.success) return Response.json({ error: 'invalid_body' }, { status: 400 });
  if (parsed.data.forPublish && isXSendDisabled()) return Response.json({ error: 'x_send_disabled' }, { status: 409 });
  try {
    const project = await resolveProject(user.id, parsed.data.projectId);
    const scope = { ...project, userId: user.id, verifiedUser: user };
    const input = save ? saveSchema.parse(parsed.data) : null;
    const conversation = input
      ? await saveComposerInput(scope, input.conversationId, input.inputRevision, input.input)
      : parsed.data.replyTargetPostId
        ? await ensureReplyConversation(scope, parsed.data.replyTargetPostId)
        : await ensureComposerConversation(scope, parsed.data.conversationId ?? null);
    return Response.json(conversation);
  } catch (error) {
    const message = error instanceof Error ? error.message : '';
    if (/reply_target_unknown/.test(message)) return Response.json({ error: 'reply_target_unknown' }, { status: 404 });
    if (/reply_target_conflict/.test(message)) return Response.json({ error: 'reply_target_conflict' }, { status: 409 });
    if (/reply_account_unavailable|reply_target_required/.test(message)) return Response.json({ error: message }, { status: 409 });
    if (error instanceof ProjectNotFoundError || error instanceof WorkspaceNotFoundError || /project_not_found|conversation_not_found|post_not_found/.test(message)) {
      return Response.json({ error: 'conversation_not_found' }, { status: 404 });
    }
    if (message.includes('input_snapshot_changed')) return Response.json({ error: 'input_snapshot_changed' }, { status: 409 });
    return Response.json({ error: 'conversation_save_failed' }, { status: 503 });
  }
}

export const POST = (request: Request) => handle(request, false);
export const PATCH = (request: Request) => handle(request, true);
