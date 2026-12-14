import 'server-only';
import { createHash } from 'node:crypto';
import { tool, type ToolSet } from 'ai';
import { z, ZodError } from 'zod';
import { isSelfHostOriginPair } from '@/lib/csp';
import { isXSendDisabled } from '@/lib/services/x-publish-mode';
import { mcpErrorOf, mcpInvalidArguments } from '@/lib/mcp/errors';
import { mcpRegistry } from '@/lib/mcp/registry';
import type { McpCall, McpToolRegistration } from '@/lib/mcp/tools';
import { principalOf } from '@/lib/mcp/idempotency';
import { logEvent, truncate } from '@/lib/log';
import { rateLimit, RATE_LIMITS } from '@/lib/rate-limit';
import { CHAT_CONFIRMED_ACTIONS } from './catalog';
import { CHAT_MAX_SAME_TOOL_CALLS, CHAT_MAX_TOOL_CALLS, CHAT_TOOL_NOTE_RESERVE_BYTES, CHAT_TOOL_RESULT_BYTES, clipBytes } from './bounds';
import { authorHeaderOf, chatPostsOf, type ChatPost } from './post-cards';
import { DeadlineError, withDeadline } from '@/lib/services/deadline';
import type { NextStep } from './next-steps';
import { McpToolError } from '@/lib/mcp/errors';
import { stripAiTypography } from '@/lib/text/strip-typography';




/** A part the UI renders. `transient` parts reach the stream only (activity), never the stored message. */
export type ChatPart =
  | { type: 'data-thread'; data: { threadId: string }; transient: true }
  | { type: 'data-activity'; data: { tool: string; label: string; status?: 'done' | 'failed' }; transient: true }
  | { type: 'data-card'; data: { tool: string; result: unknown } }
  | { type: 'data-followups'; data: { items: NextStep[] } }
  | { type: 'data-reply-drafts'; data: { drafts: { post_id: string; text: string }[] } }
  | { type: 'data-error'; data: { code: string; message: string } };

/** Turn state the tools set: a preview card ends the turn. */
/** `cursors`: next-page cursors this turn's results carried; `writes`: the write tools that succeeded this turn. */
export interface ChatToolState { calls: number; turnId?: string; cursors?: Set<string>; writes?: Set<string>; language?: 'en' | 'ru'; stopped?: () => boolean;
  /** The posts this turn's reads returned, by id: show_posts shows the ones the answer names, as their cards. */
  shown?: Map<string, { post: ChatPost; tool: string }>;
  /** Cards held until the turn ends (the analytics tiles): a remix turn drops them, see flushDeferred. */
  deferred?: ChatPart[];
  /** The post ids already shown as cards this turn (the top posts under the analytics tiles, then show_posts). */
  cards?: Set<string>;
  /** The model's own next steps (suggest_followups), shown once the turn ends. */
  followups?: string[];
  /** The credits a remix saved as its post this turn: the post is charged in its save, apart from the turn's settlement. */
  postCredits?: number;
  /** Every tool this turn ran, in order (the next steps of an answer without a model's own follow-ups use the last of them). */
  used?: string[] }

/** The tools that save posts to Review: only their results show post cards. */
const SAVES_TO_REVIEW = new Set(['studio_posts_create', 'post_remix']);
/** A thread saved as one draft: its card is the thread, all its posts together. Each call is one thread ("4 threads" is four calls). */
const THREAD_TOOLS = new Set(['thread_create']);
/** What worked without named posts: the top posts by views of the turn's post analytics reads, at most this many. */
const TOP_POSTS_SHOWN = 3;
/** The analytics reads that carry posts: the per-post list and the overview's best post. */
/** The most one tool step may run before it ends with a message. */
const TOOL_STEP_MS = 90_000;
const ANALYTICS_POST_TOOLS = new Set(['analytics_posts', 'analytics_overview']);
/** The reads the credits card belongs to: an answer that made only these reads is about the credits. */
const CREDIT_READS = new Set(['credits_get', 'limits_get']);
/** The balance a credits read shows: credits_get is the snapshot, limits_get carries it as `credits`. */
const creditSnapshotOf = (name: string, result: unknown): unknown => (name === 'limits_get' ? (result as { credits?: unknown } | null)?.credits : result);
/** The analytics reads whose period the answer's tiles show (the first of them in a turn). */
const ANALYTICS_TILE_TOOLS = new Set(['analytics_overview', 'analytics_posts']);
/** The reads whose posts are reply targets: each card is a Home reply card with its reply block. */
export const REPLY_CARD_TOOLS = new Set(['mentions_unreplied', 'reply_targets_find', 'mentions_list']);
/** Tools that run once per turn besides the writes (X reads that spend the sync budget). */
const ONCE_PER_TURN = new Set(['feeds_refresh', 'mentions_sync']);
/** The tools that write posts take the user's language; the chat fills it from the last message when the model does not. */
const LANGUAGE_TOOLS = new Set(['studio_posts_create', 'post_remix']);
export type ChatEmit = (part: ChatPart) => void;

/** The step label the stream shows while a tool runs. Tools without a label read "Running <name>...". */
const ACTIVITY: Record<string, string> = {
  queue_get: 'Reading your Queue...',
  posts_list: 'Reading your posts...',
  studio_posts_list: 'Reading your Review posts...',
  mentions_list: 'Reading your mentions...',
  my_replies_list: 'Reading your replies...',
  feeds_list: 'Reading your Feeds...',
  context_get: 'Reading your Context...',
  context_history: 'Reading your Context history...',
  credits_get: 'Checking your credits...',
  limits_get: 'Checking your limits...',
  billing_get: 'Reading your plan...',
  writers_list: 'Reading your writers...',
  analytics_overview: 'Reading your analytics...',
  analytics_series: 'Reading your analytics...',
  analytics_posts: 'Reading your analytics...',
  author_analysis: 'Analysing the author...',
  bangers_search: 'Searching the strongest posts...',
  mentions_sync: 'Syncing your mentions...',
  mentions_unreplied: 'Reading your unanswered mentions...',
  feeds_refresh: 'Refreshing your Feeds...',
  draft_create: 'Saving your draft...',
  schedule_preview: 'Checking your schedule...',
  queue_slots_preview: 'Checking your Queue slots...',
  context_preview: 'Checking your Context change...',
  writer_run: 'Running your writer...',
  daily_posts_run: 'Writing today\'s posts...',
  memory_list: 'Reading your saved habits...',
  memory_save: 'Saving a habit...',
  memory_forget: 'Removing a saved habit...',
};
const activityOf = (name: string): string => ACTIVITY[name] ?? `Running ${name.replace(/_/g, ' ')}...`;

/** What the model reads of one tool result: the result itself when it fits, else its first bytes with a note. */
export function boundedResult(result: unknown): unknown {
  const json = JSON.stringify(result) ?? 'null';
  const clipped = clipBytes(json, CHAT_TOOL_RESULT_BYTES - CHAT_TOOL_NOTE_RESERVE_BYTES);
  if (!clipped.truncated) return result;
  return {
    truncated: true,
    note: 'This result was cut to fit this turn. Ask for a narrower query (fewer items or a shorter period) if you need the rest.',
    json: clipped.text,
  };
}

/**
 * One registry tool, run in process for the chat principal: call cap, rate limit, then the handler; a failure is an answer,
 * not a throw. Each call announces itself, then ends with a done or failed activity for the same tool (one line in the UI).
 */
/**
 * A Context change from the chat sets only the fields the model sent with a value. A null, "" or [] inside `changes` (a field
 * the model did not mean to touch) is dropped, so a preview cannot blank About, rules, style, interests or products. Clearing a field is done
 * in the Context screen, not in the chat.
 */
export function pruneContextChanges(name: string, args: Record<string, unknown>): Record<string, unknown> {
  if (name !== 'context_preview' || !args.changes || typeof args.changes !== 'object' || Array.isArray(args.changes)) return args;
  const empty = (item: unknown) => item === null || item === '' || (Array.isArray(item) && item.length === 0);
  const keep = (value: Record<string, unknown>) => Object.fromEntries(Object.entries(value).filter(([, item]) => !empty(item)));
  const changes = keep(args.changes as Record<string, unknown>);
  if (Array.isArray(changes.products)) {
    const products = changes.products.flatMap((product) => (product && typeof product === 'object' ? [keep(product as Record<string, unknown>)] : []));
    if (products.length) changes.products = products;
    else delete changes.products;
  }
  return { ...args, changes };
}

/**
 * What the model sent, as the tool reads it. An argument sent as null or "" is absent. A cursor counts only when an earlier
 * result of this turn carried it: a cursor the model made up answers invalid_cursor. No arguments at all is {}.
 */
export function toModelArgs(raw: unknown, state: Pick<ChatToolState, 'cursors'>): Record<string, unknown> {
  const sent = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw as Record<string, unknown> : {};
  const args = Object.fromEntries(Object.entries(sent).filter(([, value]) => value !== null && value !== ''));
  if (typeof args.cursor === 'string' && !state.cursors?.has(args.cursor)) delete args.cursor;
  return args;
}

/**
 * A write tool's idempotency key, derived from the turn, the tool and its arguments: an identical repeat within the turn is
 * the same write, so it returns the first answer instead of saving the posts again (the model cannot pick a new key).
 */
function turnWriteKey(turnId: string | undefined, name: string, args: unknown): string {
  return createHash('sha256').update(JSON.stringify([turnId ?? '', name, args], (_key, value) =>
    value && typeof value === 'object' && !Array.isArray(value) ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b))) : value))
    .digest('hex');
}

/** The argument shapes for the dev log: strings cut to 80 characters, other values by type (never a token). */
function argsForLog(raw: unknown): Record<string, unknown> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { _: raw === null ? 'null' : typeof raw };
  return Object.fromEntries(Object.entries(raw).map(([key, value]) => [key, typeof value === 'string' ? truncate(value, 80)
    : value === null ? null : typeof value === 'number' || typeof value === 'boolean' ? value : typeof value]));
}

/**
 * The long dashes the model writes into a post or draft are removed before it is saved: the product's no-dash rule for
 * generated text (the Post Studio generator already applies it to its own posts).
 */
export function withoutLongDashes(name: string, args: Record<string, unknown>): Record<string, unknown> {
  if (name === 'thread_create' && Array.isArray(args.posts)) return { ...args, posts: args.posts.map((post) => typeof post === 'string' ? stripAiTypography(post) : post) };
  if ((name === 'draft_create' || name === 'draft_update_preview') && typeof args.text === 'string') return { ...args, text: stripAiTypography(args.text) };
  return args;
}

/** Every next-page cursor in a result: the only cursors the model may send back. */
function cursorsOf(result: unknown): string[] {
  return [...JSON.stringify(result ?? null).matchAll(/"nextCursor":"([^"\\]+)"/g)].map((match) => match[1]);
}

/** The saved posts of a write's result (id and text each), when the result has any: a card shows each one. */
function postsOf(result: unknown): { id: string; text: string }[] | null {
  const posts = (result as { posts?: unknown } | null)?.posts;
  if (!Array.isArray(posts)) return null;
  const saved = posts.flatMap((post) => {
    const { id, text } = (post ?? {}) as { id?: unknown; text?: unknown };
    return typeof id === 'string' && typeof text === 'string' ? [{ id, text }] : [];
  });
  return saved.length > 0 ? saved : null;
}

/**
 * One registry tool, run in process for the chat principal: call cap, one successful call per write tool per turn, rate
 * limit, then the handler; a failure is an answer, not a throw. Each call announces itself, then ends with a done or failed
 * activity for the same tool (one line in the UI).
 */
async function runRegistered(call: McpCall, reg: McpToolRegistration, rawArgs: unknown, emit: ChatEmit, state: ChatToolState): Promise<unknown> {
  state.calls += 1;
  state.cursors ??= new Set();
  state.writes ??= new Set();
  state.shown ??= new Map();
  state.cards ??= new Set();
  state.used ??= [];
  state.used.push(reg.name);
  const label = activityOf(reg.name);
  const modelArgs = withoutLongDashes(reg.name, pruneContextChanges(reg.name, toModelArgs(rawArgs, state)));
  const args = LANGUAGE_TOOLS.has(reg.name) && modelArgs.language === undefined && state.language ? { ...modelArgs, language: state.language } : modelArgs;
  const sent = reg.write ? { ...args, idempotencyKey: turnWriteKey(state.turnId, reg.name, args) } : args;
  // A write, a preview and the once-per-turn reads run once per turn: a repeat answers with the first result.
  const once = (reg.write && !THREAD_TOOLS.has(reg.name)) || reg.kind === 'preview' || ONCE_PER_TURN.has(reg.name);
  const finish = (status: 'done' | 'failed') => emit({ type: 'data-activity', data: { tool: reg.name, label, status }, transient: true });
  emit({ type: 'data-activity', data: { tool: reg.name, label }, transient: true });
  // A read paged again and again (the same tool over and over) ends its answer: the model answers with the results it has.
  if (reg.kind === 'read' && state.used.filter((name) => name === reg.name).length >= CHAT_MAX_SAME_TOOL_CALLS) {
    finish('failed');
    return { error: { code: 'tool_repeat', message: `${reg.name} already ran ${CHAT_MAX_SAME_TOOL_CALLS} times in this turn. Answer with the results you have.` } };
  }
  if (state.calls > CHAT_MAX_TOOL_CALLS) {
    finish('failed');
    return { error: { code: 'tool_limit', message: 'This turn has used its tool calls. Answer with what you have.' } };
  }
  // A tool that has not started when the user stops does not start (a tool already running finishes).
  if (state.stopped?.()) {
    finish('failed');
    return { error: { code: 'stopped', message: 'The user stopped this answer. Do not call more tools; answer in one line.' } };
  }
  if (once && state.writes.has(reg.name)) {
    finish('failed');
    return { error: { code: 'already_ran', message: `${reg.name} already ran in this turn. Answer with its result above; do not call it again.` } };
  }
  const limit = await rateLimit(RATE_LIMITS.mcpKey, `key:${principalOf(call)}`);
  if (!limit.success) {
    finish('failed');
    return { error: { code: 'rate_limited', message: 'Too many requests. Try again in a minute.' } };
  }
  const started = Date.now();
  try {
    // A step never waits on a service forever: past TOOL_STEP_MS it ends with a clear message (a write saves nothing it did not finish).
    const result = await withDeadline(reg.handler(sent), TOOL_STEP_MS).catch((error: unknown) => {
      if (error instanceof DeadlineError) throw new McpToolError('timeout', 'That step took too long.', 'Try again in a moment.');
      throw error;
    });
    logEvent('chat', 'tool_call', { tool: reg.name, kind: reg.kind, result: 'ok', durationMs: Date.now() - started });
    finish('done');
    for (const cursor of cursorsOf(result)) state.cursors.add(cursor);
    if (once) state.writes.add(reg.name);
    // One card per post, and only for the tools that saved it to Review. A thread is one card with all its posts.
    // A remix shows its source post first (labelled Source), then the new post's Review card.
    if (reg.name === 'post_remix') {
      const source = state.shown?.get(String((sent as { id?: unknown }).id));
      if (source) {
        state.cards?.add(source.post.id);
        emit({ type: 'data-card', data: { tool: reg.name, result: { read: true, posts: [source.post], replies: false, projectId: call.projectId, source: true } } });
      }
    }
    if (SAVES_TO_REVIEW.has(reg.name)) {
      for (const post of postsOf(result) ?? []) emit({ type: 'data-card', data: { tool: reg.name, result: { posts: [post] } } });
    }
    if (reg.name === 'post_remix') state.postCredits = (state.postCredits ?? 0) + ((result as { creditsSpent?: number } | null)?.creditsSpent ?? 0);
    // A thread is its composer entry: its card is the Drafts card of that entry (post_id), with the posts as the fallback.
    if (THREAD_TOOLS.has(reg.name) && postsOf(result)) emit({ type: 'data-card', data: { tool: reg.name, result: { posts: postsOf(result), post_id: (result as { post_id?: unknown }).post_id } } });
    // A read that shows posts: each as its own card (X posts with metrics, your own posts), and an author's header.
    // A read's posts are kept for show_posts: only the posts the answer names become cards. An author's header is the answer's.
    const read = chatPostsOf(reg.name, result);
    for (const post of read ?? []) state.shown.set(post.id, { post, tool: reg.name });
    const author = authorHeaderOf(reg.name, result);
    if (author) emit({ type: 'data-card', data: { tool: reg.name, result: { read: true, posts: [], author, replies: false, projectId: call.projectId } } });
    // A preview's card: the model then says in a sentence what it changes, and the user confirms the card.
    if (reg.kind === 'preview') emit({ type: 'data-card', data: { tool: reg.name, result } });
    // The blocks an answer is about: the analytics tiles of the period (once a turn), and the account's credits block.
    // The tiles wait for the end of the turn: an answer that remixes a post shows its source and its Review card only.
    if (ANALYTICS_TILE_TOOLS.has(reg.name) && state.used.filter((name) => ANALYTICS_TILE_TOOLS.has(name)).length === 1) {
      (state.deferred ??= []).push({ type: 'data-card', data: { tool: reg.name, result: { show: 'analytics', period: String((args as { period?: unknown }).period ?? '30d') } } });
    }
    // The card shows the snapshot this answer read, so the number the answer states and the card's number are one value.
    if (!isSelfHostOriginPair() && CREDIT_READS.has(reg.name)) (state.deferred ??= []).push({ type: 'data-card', data: { tool: reg.name, result: { show: 'credits', snapshot: creditSnapshotOf(reg.name, result) } } });
    return boundedResult(result);
  } catch (error) {
    const mapped = error instanceof ZodError ? mcpInvalidArguments(error.issues) : mcpErrorOf(error);
    const route = error as { routeStatus?: unknown; routeError?: unknown };
    logEvent('chat', 'tool_call', { tool: reg.name, kind: reg.kind, result: 'error', code: mapped.code, durationMs: Date.now() - started,
      message: mapped.payload().message,
      // The route's status and error key; the argument paths only, never their values.
      ...(route.routeStatus !== undefined ? { routeStatus: route.routeStatus, routeError: route.routeError } : {}),
      ...(error instanceof ZodError ? { issues: error.issues.map((issue) => issue.path.join('.')) } : {}),
      // Dev only: the arguments the model sent, strings cut to 80 characters.
      ...(process.env.NODE_ENV !== 'production' ? { args: argsForLog(rawArgs) } : {}) });
    finish('failed');
    return { error: mapped.payload() };
  }
}

/** The cards held until the turn ends are shown, unless the turn remixed a post (its cards are the source and the new post). */
export function flushDeferred(emit: ChatEmit, state: ChatToolState): void {
  const used = state.used ?? [];
  let creditsShown = false;
  for (const part of state.deferred ?? []) {
    const show = (part as { data: { result: { show?: string } } }).data.result.show;
    // The analytics tiles are not about a remix; the credits card is about the answer only when the answer read nothing else,
    // and one answer shows one credits card (credits_get and limits_get both carry the balance).
    if (show === 'analytics' && used.includes('post_remix')) continue;
    if (show === 'credits' && (creditsShown || !used.filter((name) => name !== 'memory_list').every((name) => CREDIT_READS.has(name)))) continue;
    if (show === 'credits') creditsShown = true;
    emit(part);
  }
}

/**
 * What worked, when the answer shows no post card: the top posts by views of the turn's post analytics reads, as cards under the
 * tiles. A read of a page the answer does not name is not shown, so this is the fallback for an answer that names no post.
 */
export function showTopPosts(call: McpCall, emit: ChatEmit, state: ChatToolState): void {
  if (state.cards?.size || state.used?.includes('post_remix')) return;
  const top = [...(state.shown?.values() ?? [])].filter(({ tool }) => ANALYTICS_POST_TOOLS.has(tool)).map(({ post }) => post)
    .sort((a, b) => (b.metrics?.views ?? 0) - (a.metrics?.views ?? 0)).slice(0, TOP_POSTS_SHOWN);
  if (!top.length) return;
  for (const post of top) state.cards?.add(post.id);
  emit({ type: 'data-card', data: { tool: 'analytics_posts', result: { read: true, posts: top, replies: false, projectId: call.projectId } } });
}

/** The model's tools for one turn: every registry tool but `confirm`, plus the two UI-only tools. */
export function chatTools(call: McpCall, emit: ChatEmit, state: ChatToolState): ToolSet {
  const tools: ToolSet = {};
  const sendDisabled = isXSendDisabled();
  for (const reg of mcpRegistry(call)) {
    if (reg.kind === 'confirm' || reg.kind === 'execute') continue;
    // A direct write the chat offers only as its preview and Confirm pair (the pair is in the registry, see confirmed-action.ts).
    if ((CHAT_CONFIRMED_ACTIONS as readonly string[]).includes(reg.name)) continue;
    tools[reg.name] = tool({
      description: reg.description,
      inputSchema: z.object(reg.input),
      execute: (args) => runRegistered(call, reg, args, emit, state),
    });
  }
  // The reply drafts of this answer: each reply box of a mention or reply-target card opens with its draft (the user sends it).
  // The posts the answer names, as their cards (ids from this turn's reads). A list the answer does not name is not shown.
  tools.show_posts = tool({
    description: sendDisabled
      ? 'Show cards only for the posts your answer names, by post_id from this turn’s results. Never show a whole list.'
      : 'Show the posts your answer is about as their cards, by post_id from this turn\'s results. Show only the posts you name in the answer (the best one, the ones to reply to, the ones to schedule); never a whole list.',
    inputSchema: z.object({ post_ids: z.array(z.string().min(1).max(64)).min(1).max(10) }),
    execute: async ({ post_ids }) => {
      state.shown ??= new Map();
      state.cards ??= new Set();
      const found = post_ids.flatMap((id) => state.shown?.get(id) ?? []).filter(({ post }) => !state.cards?.has(post.id));
      const groups = new Map<string, { tool: string; replies: boolean; posts: ChatPost[] }>();
      for (const { post, tool: source } of found) {
        const key = `${source}`;
        const group = groups.get(key) ?? { tool: source, replies: REPLY_CARD_TOOLS.has(source), posts: [] };
        group.posts.push(post);
        state.cards?.add(post.id);
        groups.set(key, group);
      }
      for (const group of groups.values()) {
        emit({ type: 'data-card', data: { tool: group.tool, result: { read: true, posts: group.posts, replies: group.replies, projectId: call.projectId } } });
      }
      return { shown: found.length, missing: post_ids.filter((id) => !state.shown?.has(id)) };
    },
  });
  tools.draft_replies = tool({
    description: sendDisabled
      ? 'Write one short reply draft per post shown in a card, using its post_id, only when asked. This fills the reply boxes. Sending replies is disabled locally.'
      : 'Write the reply drafts the user asked for: one short reply per post shown in a card (post_id from its result). Each fills that post\'s reply box; nothing is sent until the user presses Reply.',
    inputSchema: z.object({ drafts: z.array(z.object({ post_id: z.string().min(1).max(64), text: z.string().min(1).max(500) })).min(1).max(10) }),
    execute: async ({ drafts }) => {
      emit({ type: 'data-reply-drafts', data: { drafts: drafts.map((draft) => ({ ...draft, text: stripAiTypography(draft.text) })) } });
      return { drafted: drafts.length };
    },
  });
  tools.suggest_followups = tool({
    description: 'Show up to 3 short follow-up suggestions as chips the user can tap. Use it after your answer.',
    inputSchema: z.object({ items: z.array(z.string().min(1).max(60)).min(1).max(3) }),
    execute: async ({ items }) => {
      // The turn shows its chips once, at its end, with the schedule chip first when it previews a schedule.
      state.followups = items;
      return { shown: items.length };
    },
  });
  return tools;
}
