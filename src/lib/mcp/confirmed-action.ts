import { z } from 'zod';
import { CHAT_CONFIRMED_ACTIONS } from '@/lib/chat/catalog';
import { readStudioPost } from '@/lib/post-studio/posts';
import { CONFIRM_TOKEN_MAX_LENGTH } from './confirm-token';
import { McpToolError } from './errors';
import { checkAttachSource } from './media-tools';
import { openFor, previewTool, sealFor } from './queue-tools';
import type { McpCall, McpToolRegistration } from './tools';
import { writeTool } from './write-tools';

/**
 * A change that runs only after a preview and a Confirm. For a direct write, the pair is `<name>_preview`, which shows the
 * summary lines and returns a token that binds the exact arguments, and `<name>_confirm`, which runs the write with those
 * arguments, once per token. The direct write stays in the registry for MCP keys; the chat offers only the pair.
 */
export function confirmedActionOf(call: McpCall, reg: McpToolRegistration, summary: (args: Record<string, unknown>) => Promise<string[]>,
  cards?: (args: Record<string, unknown>) => Promise<unknown[]>): McpToolRegistration[] {
  const shape = Object.fromEntries(Object.entries(reg.input).filter(([key]) => key !== 'idempotencyKey'));
  const schema = z.object(shape);
  const actionBody = z.object({ tool: z.string(), args: z.record(z.string(), z.unknown()) }).strict();
  const preview = previewTool(call, `${reg.name}_preview`, `Preview: ${reg.description} Nothing changes until ${reg.name}_confirm with the token.`, shape,
    async (args) => {
      const sealed = sealFor(call, 'action', { tool: reg.name, args: args as Record<string, unknown> });
      const posts = cards ? { posts: await cards(args as Record<string, unknown>) } : {};
      return { summary: await summary(args as Record<string, unknown>), ...posts, token: sealed.token, expiresAt: sealed.expiresAt };
    });
  const confirm = writeTool(call, `${reg.name}_confirm`, `Apply the change that ${reg.name}_preview showed, after the user approved it.`,
    { token: z.string().min(1).max(CONFIRM_TOKEN_MAX_LENGTH).describe('The token from the preview.') },
    async ({ token }) => {
      const body = openFor(call, token, 'action', actionBody);
      if (body.tool !== reg.name) throw new McpToolError('confirm_token_invalid', 'This confirm token is not valid for this tool.', 'Run the preview again, then confirm the new token.');
      // The direct write runs with exactly the arguments the preview showed; its own answer is the confirm's answer.
      return { response: await reg.handler(schema.parse(body.args)), targetIds: [] };
    }, undefined, true);
  return [preview, confirm];
}

/** The direct writes the chat offers only as a preview and a Confirm (their MCP tools stay as they are for keys). */
export const CONFIRMED_ACTION_NAMES = CHAT_CONFIRMED_ACTIONS;

const TEXT_IN_SUMMARY = 120;
const clip = (text: string) => (text.length > TEXT_IN_SUMMARY ? `${text.slice(0, TEXT_IN_SUMMARY)}...` : text);

/** The Review cards a preview shows for its posts (text as the card shows it, never as a plain line). */
export function actionCardsOf(call: McpCall, name: string): ((args: Record<string, unknown>) => Promise<unknown[]>) | undefined {
  if (name !== 'studio_posts_set') return undefined;
  return async ({ ids }) => {
    const list = Array.isArray(ids) ? ids.map(String) : [];
    const posts = await Promise.all(list.map((id) => readStudioPost(call.userId, id).catch(() => null)));
    return posts.flatMap((post) => (post ? [{ id: post.id, text: post.text, kind: 'own', createdAt: null, permalink: null, author: null,
      metrics: null, review: true, timeLabel: null, draft: null, answered: false }] : []));
  };
}

 
async function reviewPostOf(call: McpCall, postId: unknown): Promise<string> {
  const post = typeof postId === 'string' ? await readStudioPost(call.userId, postId).catch(() => null) : null;
  return post ? `the Review post "${clip(post.text)}"` : 'a Review post';
}

/** The lines a preview card shows for each action: what changes, in the user's own words (never only ids where a text exists). */
export function actionSummaryOf(call: McpCall, name: string): (args: Record<string, unknown>) => Promise<string[]> {
  switch (name) {
    case 'studio_posts_set':
      return async ({ ids, action }) => {
        const list = Array.isArray(ids) ? ids.map(String) : [];
        return [`${action === 'draft' ? 'Save as drafts' : 'Dismiss'} ${list.length} Review post(s):`];
      };
    case 'media_attach':
      return async (args) => {
        await checkAttachSource(call, args);
        return [`Attach this photo to ${await reviewPostOf(call, args.postId)}.`];
      };
    case 'media_detach':
      return async (args) => [`Remove this photo from ${await reviewPostOf(call, args.postId)}.`];
    case 'memory_save':
      return async ({ text }) => [`Remember: ${String(text ?? '')}`];
    case 'memory_forget':
      return async ({ id }) => [`Forget the saved habit ${String(id ?? '')}`];
    case 'product_create':
      return async ({ url }) => [`Add a product from ${String(url ?? '')}`];
    case 'product_add_update':
      return async ({ product_id, text }) => [`Add an update to product ${String(product_id ?? '')}:`, String(text ?? '')];
    case 'writer_run':
      return async ({ id }) => [`Run the writer ${String(id ?? '')} now.`];
    case 'daily_posts_run':
      return async () => ['Write today\'s Daily posts now.'];
    default:
      return async (args) => Object.entries(args).filter(([, value]) => value !== undefined && value !== null)
        .slice(0, 12).map(([key, value]) => `${key}: ${typeof value === 'string' ? clip(value) : JSON.stringify(value)}`);
  }
}
