import { isSelfHostOriginPair } from '@/lib/csp';
import { z } from 'zod';
import { AiContextUnavailableError, type AiContext } from '@/lib/ai-context/types';
import { AI_ACTION_PRICES } from '@/lib/ai-credits/quote';
import { contextPlanOf, MANUAL_POST_MAX, ManualCreditsRefused, remixPlan, requestPrefixOf, savePosts, topicPlan, type ManualResult, type ManualScope } from '@/lib/post-studio/manual-posts';
import { resolveProject } from '@/lib/projects/resolve';
import { McpToolError } from './errors';
import { principalOf } from './idempotency';
import { findPost } from './reply-tools';
import type { McpCall, McpToolRegistration } from './tools';
import { writeTool } from './write-tools';
import { DeadlineError, withDeadline } from '@/lib/services/deadline';




const MY_CONTEXT = 'my_context';


const requestKey = z.string().min(1).max(100)
/** The language the posts are written in: the language of the user's message (the chat fills it when the model does not). */
const LANGUAGE_ARG = z.enum(['en', 'ru']).optional().describe('The language to write the posts in: ru for a Russian request, en for English. Use the language of the user\'s last message.')
  .describe('Required. A client request id, new for each request (for example a UUID). A retry with the same id returns the first result and charges nothing again.');

function keyOf(key: string | undefined): string {
  if (key === undefined) throw new McpToolError('invalid_arguments', 'Send an idempotencyKey.', 'Send a new idempotencyKey, then retry.');
  return key;
}

/** The write's scope: the owned project's workspace, and the ledger prefix of this request id. */
async function scopeOf(call: McpCall, key: string): Promise<ManualScope> {
  const project = await resolveProject(call.userId, call.projectId);
  return {
    userId: call.userId, workspaceId: project.workspaceId, projectId: project.projectId,
    requestPrefix: requestPrefixOf(principalOf(call), key),
  };
}

/** Context not ready, or no credits for one post, are the caller's to finish: refusals with a remedy, not server failures. */
async function guardContext(write: () => Promise<ManualResult>): Promise<ManualResult> {
  try {
    return await write();
  } catch (error) {
    if (error instanceof AiContextUnavailableError) {
      throw new McpToolError('context_unavailable', 'Your PostMine Context is not ready to write from yet.', 'Finish your PostMine Context, then send a new idempotencyKey.');
    }
    if (error instanceof ManualCreditsRefused) {
      throw new McpToolError('insufficient_credits', 'Not enough AI credits for this action.', 'Top up AI credits in PostMine Account > Billing, then retry.');
    }
    throw error;
  }
}

/** `ok` when every post was saved, `partial` when some were, `error` when none was. */
function outcomeOf(result: ManualResult): 'ok' | 'partial' | 'error' {
  return result.saved === result.requested ? 'ok' : result.saved > 0 ? 'partial' : 'error';
}

/** The most a remix waits for its source post. */
const SOURCE_READ_MS = 20_000;

export function mcpStudioCreateTools(call: McpCall): McpToolRegistration[] {
  const local = isSelfHostOriginPair();
  return [
    writeTool(call, 'studio_posts_create',
      `Write 1 to ${MANUAL_POST_MAX} posts in your voice and save them to Review, like Post Studio posts. Call it once per request, with count set to the number of posts asked for. Write from a topic, or send ${MY_CONTEXT} to write from your PostMine Context. ${local ? 'Uses your configured provider.' : `Each saved post costs ${AI_ACTION_PRICES.postGenerate} AI credits; a post that fails is not charged. When credits run out, the posts already saved are kept and creditsRanOut is true.`} Send a new idempotencyKey for each new request: a retry with the same key returns the first result and charges nothing again.`,
      {
        count: z.number().int().min(1).max(MANUAL_POST_MAX).default(1).describe(`Posts to write, 1 to ${MANUAL_POST_MAX} (default 1).`),
        language: LANGUAGE_ARG,
        brief: z.union([z.string().trim().min(1).max(2000), z.literal(MY_CONTEXT)])
          .describe(`What the posts are about (a topic, up to 2000 characters), or ${MY_CONTEXT} to write from your PostMine Context.`),
        idempotencyKey: requestKey,
      },
      async (args, key) => {
        const planFor = args.brief === MY_CONTEXT
          ? (index: number, context: AiContext) => contextPlanOf(index, context, args.language)
          : () => topicPlan(args.brief, args.language);
        const result = await guardContext(async () => savePosts(await scopeOf(call, keyOf(key)), planFor, args.count));
        return { response: result, targetIds: result.posts.map((post) => post.id), outcome: outcomeOf(result) };
      }),

    writeTool(call, 'post_remix',
      `Write a new post that keeps the structure of one of your own posts (a composer or Post Studio post, by the id post_get returns) with new content from a brief, and save it to Review like a Post Studio post. ${local ? 'Uses your configured provider.' : `It costs ${AI_ACTION_PRICES.postGenerate} AI credits when saved; a failed post is not charged.`} Send a new idempotencyKey for each new request.`,
      {
        id: z.string().min(1).max(64).describe('Post id from posts_list, post_get or mentions_list: one of your own posts (composer, Post Studio, or a published X post of yours).'),
        brief: z.string().trim().min(1).max(2000).describe('What the new post is about.'),
        language: LANGUAGE_ARG,
        idempotencyKey: requestKey,
      },
      async (args, key) => {
        // A read that does not answer in time is a clear failure, not a wait: the post is not remixed and nothing is charged.
        const source = await withDeadline(findPost(call, args.id), SOURCE_READ_MS).catch((error: unknown) => {
          if (error instanceof DeadlineError) throw new McpToolError('timeout', 'Reading that post took too long.', 'Try again in a moment.');
          throw error;
        });
        if (source.source !== 'composer' && source.source !== 'post_studio' && !(source.source === 'x' && source.own)) {
          throw new McpToolError('invalid_arguments', 'Only your own posts can be remixed.', 'Pass a post id from posts_list, mentions_list or post_get.');
        }
        const text = source.text;
        if (!text || text.trim() === '') throw new McpToolError('invalid_arguments', 'That post has no text to remix.', 'Pass a post that has text.');
        const result = await guardContext(async () => savePosts(await scopeOf(call, keyOf(key)), () => remixPlan(text, args.brief, args.language), 1));
        return { response: result, targetIds: [args.id, ...result.posts.map((post) => post.id)], outcome: outcomeOf(result) };
      },
      ({ id }) => [id]),
  ];
}
