import { z } from 'zod';
import { resolveExtensionRequestAuth } from '@/lib/auth/extension-server-auth';
import { resolveProject, ProjectNotFoundError } from '@/lib/projects/resolve';
import { WorkspaceNotFoundError } from '@/lib/projects/mutations';
import { loadComposerCard, loadComposerThread } from '@/lib/composer/store';
import { ensureComposerConversation } from '@/lib/composer/conversations';
import { readComposerTurnImages } from '@/lib/services/post-images';
import { readPostSchedules } from '@/lib/posts/schedule-service';
import { PostImageError } from '@/lib/services/post-image-decoder';
import { logError, logEvent } from '@/lib/log';

const querySchema = z.object({ projectId: z.string().uuid(), conversationId: z.string().uuid(), cardId: z.string().uuid().optional() });

type ComposerGetTimings = {
  authMs: number;
  projectMs: number;
  conversationMs: number;
  cardMs: number;
  threadMs: number;
  imagesMs: number;
};

const elapsedMs = (startedAt: number): number => Math.round((performance.now() - startedAt) * 100) / 100;

export async function GET(request: Request): Promise<Response> {
  const startedAt = performance.now();
  const authStartedAt = performance.now();
  const { user, response: authResponse } = await resolveExtensionRequestAuth(request);
  if (authResponse) return authResponse;
  const timings: ComposerGetTimings = {
    authMs: elapsedMs(authStartedAt),
    projectMs: 0,
    conversationMs: 0,
    cardMs: 0,
    threadMs: 0,
    imagesMs: 0,
  };
  if (!user) return Response.json({ error: 'unauthorized' }, { status: 401 });
  const parsed = querySchema.safeParse(Object.fromEntries(new URL(request.url).searchParams));
  if (!parsed.success) return Response.json({ error: 'invalid_query' }, { status: 400 });
  try {
    const projectStartedAt = performance.now();
    const project = await resolveProject(user.id, parsed.data.projectId);
    timings.projectMs = elapsedMs(projectStartedAt);

    const conversationStartedAt = performance.now();
    const conversation = await ensureComposerConversation({ ...project, userId: user.id, verifiedUser: user }, parsed.data.conversationId, true);
    timings.conversationMs = elapsedMs(conversationStartedAt);

    const cardStartedAt = performance.now();
    const cardPromise = (parsed.data.cardId
      ? loadComposerCard(project.workspaceId, project.projectId, parsed.data.cardId)
      : Promise.resolve(null))
      .finally(() => { timings.cardMs = elapsedMs(cardStartedAt); });
    const threadStartedAt = performance.now();
    const threadPromise = loadComposerThread(
      project.workspaceId,
      project.projectId,
      conversation.conversationId,
      user.id,
    ).finally(() => { timings.threadMs = elapsedMs(threadStartedAt); });
    const imagesStartedAt = performance.now();
    const imagesPromise = readComposerTurnImages(
      { ...project, userId: user.id },
      conversation.conversationId,
    ).finally(() => { timings.imagesMs = elapsedMs(imagesStartedAt); });

    const [card, turns, images] = await Promise.all([cardPromise, threadPromise, imagesPromise]);
    

    const schedules = await readPostSchedules(
      { ...project, userId: user.id },
      turns.flatMap((turn) => turn.postId ? [turn.postId] : []),
    );
    const outcome = parsed.data.cardId && !card ? 'card_not_found' : 'completed';
    logEvent('composer-chat', 'hydration_timing', {
      ...timings,
      totalMs: elapsedMs(startedAt),
      outcome,
    });
    if (outcome === 'card_not_found') {
      return Response.json({ error: 'card_not_found' }, { status: 404 });
    }
    return Response.json({
      card,
      turns: turns.map((turn) => {
        const schedule = turn.postId ? schedules[turn.postId] : undefined;
        return { ...turn, images: images[turn.id] ?? [], ...(schedule ? { schedule } : {}) };
      }),
      conversationId: conversation.conversationId,
      conversation,
    }, { headers: { 'Cache-Control': 'private, no-store' } });
  } catch (error) {
    if (error instanceof ProjectNotFoundError || error instanceof WorkspaceNotFoundError) return Response.json({ error: 'project_not_found' }, { status: 404 });
    if (error instanceof Error && error.message.includes('conversation_not_found')) return Response.json({ error: 'conversation_not_found' }, { status: 404 });
    if (error instanceof PostImageError) {
      logError('composer', 'history_image_failed', error);
      return Response.json({ error: 'history_unavailable' }, { status: 503 });
    }
    throw error;
  }
}
