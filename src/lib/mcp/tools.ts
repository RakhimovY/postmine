import { z } from 'zod';
import { GET as creditsSnapshot } from '@/app/api/credits/snapshot/route';
import { GET as billingSnapshot } from '@/app/api/billing/snapshot/route';
import { GET as polarHistory } from '@/app/api/polar/history/route';
import { GET as contextRead } from '@/app/api/context/route';
import { GET as replySettings } from '@/app/api/feeds/reply/settings/route';
import { GET as composerDrafts } from '@/app/api/composer/drafts/route';
import { GET as freeSlotsRoute } from '@/app/api/composer/slots/free/route';
import { GET as queueSchedule } from '@/app/api/queue/schedule/route';
import { GET as writersList } from '@/app/api/post-studio/writers/route';
import { GET as studioPosts } from '@/app/api/post-studio/posts/route';
import { GET as studioRun } from '@/app/api/post-studio/runs/[id]/route';
import { GET as feedsList } from '@/app/api/feeds/route';
import { GET as mentions } from '@/app/api/replies/route';
import { GET as analyticsOverview } from '@/app/api/x-analytics/overview/route';
import { GET as analyticsSeries } from '@/app/api/x-analytics/series/route';
import { GET as analyticsPosts } from '@/app/api/x-analytics/posts/route';
import { isSelfHostOriginPair } from '@/lib/csp';
import { isXSendDisabled } from '@/lib/services/x-publish-mode';
import { COMPOSER_TABS } from '@/lib/composer-drafts/contract';
import { studioPostStatusSchema, type StudioPost } from '@/lib/post-studio/contract';
import type { StudioPage } from '@/lib/post-studio/posts';
import { PERIODS } from '@/components/dash/x-analytics/metric-map';
import { AI_ACTION_PRICES, AI_EDIT_LIMITS } from '@/lib/ai-credits/quote';
import { BILLING_NET_CENTS, MONTHLY_SLOT_PLAN, TOP_UP_SLOTS, YEARLY_SLOT_PLAN } from '@/lib/billing-catalog';
import { readMyRepliesPage, storedMyReplyAuthors } from '@/lib/replies/my-replies-page';
import type { RepliesAccountContext } from '@/lib/replies/sync';
import { listRows, toProduct } from '@/lib/products/repo';
import { resolveExtensionRepliesAccount } from '@/lib/replies/server';
import { createAdminSupabase } from '@/lib/services/supabase';
import { xRefreshDailyLeft } from '@/lib/x-read-budget';
import { mcpErrorFromRoute, McpToolError } from './errors';
import { freeSlotsForModel, LOCAL_SLOT_TIME_HINT } from './queue-plan';
import { photosOf } from './photos';
import type { ApiKeyScope } from './api-contract';
import { refreshMentionsForChat } from './mentions-refresh';
import { reachesWindow, WINDOW_PAGES, windowedRoots, windowStartOf } from './mentions-window';
import type { RepliesInboxResponse } from '@/lib/replies/contract';



export interface McpCall {
  keyId: string | null;
  userId: string;
  projectId: string;
  scopes: ApiKeyScope;
  origin: string;
  authorization: string;
}



/**
 * read: no change. write: changes data now. preview: plans a change and ends the chat turn with its card. confirm: applies a
 * previewed change with its token. execute: changes data now without a preview, so the chat never gets it (MCP clients do).
 */
export type McpToolKind = 'read' | 'write' | 'preview' | 'confirm' | 'execute';

/** One tool as the server registers it: name, kind, description, zod input shape, and a handler taking the parsed args. */
export interface McpToolRegistration {
  name: string;
  kind: McpToolKind;
  description: string;
  input: z.ZodRawShape;
  handler: (args: unknown) => Promise<unknown>;
   
  write?: boolean;
}

const pageShape = {
  limit: z.number().int().min(1).max(100).default(20).describe('Page size, 1 to 100 (default 20).'),
  cursor: z.string().min(1).max(2048).optional().describe('Cursor from the previous page nextCursor.'),
};
const periodShape = { period: z.enum(PERIODS).default('30d').describe('Analytics window.') };
const POST_SORTS = ['recent', 'views', 'likes', 'replies', 'reposts', 'bookmarks', 'interactions'] as const;

/** Calls an allowlisted route in process as the key's user; a non-2xx answer becomes the MCP error. */
export async function route(call: McpCall, handler: (request: Request) => Promise<Response>, path: string,
  query: Record<string, string | string[] | number | undefined> = {},
  write?: { method: 'POST' | 'PATCH'; body?: unknown }): Promise<unknown> {
  const answer = await routeAnswer(call, handler, path, query, write);
  if (answer.status < 200 || answer.status > 299) {
    // The route's own error key rides along for the chat log; the MCP answer is unchanged.
    const routeError = (answer.body as { error?: unknown } | null)?.error;
    throw Object.assign(mcpErrorFromRoute(answer.status, answer.body), { routeStatus: answer.status, routeError: typeof routeError === 'string' ? routeError : null });
  }
  return answer.body;
}

 
export async function routeAnswer(call: McpCall, handler: (request: Request) => Promise<Response>, path: string,
  query: Record<string, string | string[] | number | undefined> = {},
  write?: { method: 'POST' | 'PATCH'; body?: unknown }): Promise<{ status: number; body: unknown }> {
  const url = new URL(path, call.origin);
  url.searchParams.set('projectId', call.projectId);
  for (const [key, value] of Object.entries(query)) {
    if (value === undefined) continue;
    for (const item of Array.isArray(value) ? value : [String(value)]) url.searchParams.append(key, item);
  }
   
  const bearer: Record<string, string> = call.authorization ? { authorization: call.authorization } : {};
  const init: RequestInit = write
    ? { method: write.method, headers: { ...bearer, 'content-type': 'application/json' }, body: JSON.stringify(write.body ?? {}) }
    : { headers: bearer };
  const response = await handler(new Request(url, init));
  const body: unknown = await response.json().catch(() => null);
  return { status: response.status, body };
}

export function tool<S extends z.ZodRawShape>(name: string, description: string, input: S,
  run: (args: z.infer<z.ZodObject<S>>) => Promise<unknown>): McpToolRegistration {
  const schema = z.object(input);
  return { name, kind: 'read', description, input, handler: async (args) => run(schema.parse(args)) };
}



export function mcpTools(call: McpCall): McpToolRegistration[] {
  const local = isSelfHostOriginPair();
  const localAccess = { message: 'Self-hosted. No PostMine credits or subscription required. Provider charges and limits apply.' };
  return [
    tool('credits_get', local ? localAccess.message : 'AI credit balance: monthly allowance and top-up credits.', {}, async () =>
      local ? localAccess : route(call, creditsSnapshot, '/api/credits/snapshot')),
    tool('limits_get', local ? 'Remaining daily Feeds, Mentions and author analysis limits.' : 'AI credit balance, post and reply allowances, what each AI action costs in credits, and what is left today of the daily Feeds refreshes, Mentions syncs and X author analyses (each with its reset time, UTC midnight).', {}, async () => ({
      ...(local ? localAccess : {
        credits: await route(call, creditsSnapshot, '/api/credits/snapshot'),
        billing: await route(call, billingSnapshot, '/api/billing/snapshot'),
        actionPrices: AI_ACTION_PRICES,
        editLimits: AI_EDIT_LIMITS,
      }),
      dailyLimits: { feedsRefreshes: await xRefreshDailyLeft('feeds', call.userId), mentionsSyncs: await xRefreshDailyLeft('mentions', call.userId),
        authorAnalyses: await xRefreshDailyLeft('authors', call.userId) },
    })),
    tool('billing_get', local ? localAccess.message : 'Current plan, the other plans and their terms, and invoices.', {}, async () => {
      if (local) return localAccess;
      const [plan, history] = await Promise.all([
        route(call, billingSnapshot, '/api/billing/snapshot'),
        route(call, polarHistory, '/api/polar/history'),
      ]);
      return {
        plan,
        invoices: (history as { payments?: unknown }).payments ?? [],
        plans: { monthly: MONTHLY_SLOT_PLAN, yearly: YEARLY_SLOT_PLAN, topUps: TOP_UP_SLOTS, netCents: BILLING_NET_CENTS },
      };
    }),
    tool('context_get', 'Everything in PostMine Context. The Context sections are under context.sections: aboutYou, customRules, interests and creators. Your products are in products, a list where each product has the id that the product tools take and the fields they change (description, audience, problem, alwaysLink, updates). Reply settings are in replySettings.', {}, async () => ({
      context: await route(call, contextRead, '/api/context'),
      replySettings: await route(call, replySettings, '/api/feeds/reply/settings'),
      products: await productsOf(call),
    })),
    tool('posts_list', 'Your own posts by tab: drafts, scheduled, sent (with the X link) or failed. Paged. Not for mentions: use mentions_list.', {
      tab: z.enum(COMPOSER_TABS).default('drafts'),
      ...pageShape,
    }, (args) => route(call, composerDrafts, '/api/composer/drafts', { tab: args.tab, limit: args.limit, cursor: args.cursor })),
    tool('queue_get', isSelfHostOriginPair()
      ? `Read weekly Queue slots. Offer only future freeSlots in the Queue timeZone, never UTC. ${LOCAL_SLOT_TIME_HINT}${isXSendDisabled() ? ' Times are for preview only. Direct scheduling, rescheduling and sending are disabled locally.' : ' Use next_slot for schedule_one.'}`
      : 'Queue: your posting slots, the time zone and freeSlots, the next free slots (future only). Each freeSlot has localAt (its local time in timeZone, for schedule_one with that timeZone) and its label. Offer only freeSlots when you name a time. Scheduled posts are listed by posts_list with tab scheduled. Times are in the Queue time zone (timeZone); tell the user their local time, never UTC.', {}, async () => {
      const schedule = await route(call, queueSchedule, '/api/queue/schedule') as { schedule: { timeZone?: string } | null };
      // The free slots are read in the Queue's own zone: without it the answer's labels are UTC.
      const timeZone = schedule.schedule?.timeZone ?? 'UTC';
      const free = await route(call, freeSlotsRoute, '/api/composer/slots/free', { timeZone }) as { slots: { at: string; label: string }[] };
      return { schedule, timeZone, freeSlots: freeSlotsForModel(free.slots, timeZone) };
    }),
    tool('writers_list', 'Post Studio writers with their next run.', {}, () =>
      route(call, writersList, '/api/post-studio/writers')),
    tool('studio_posts_list', 'Post Studio posts: review (today\'s new) or history (30 days). Paged.', {
      view: z.enum(['review', 'history']).default('review'),
      status: z.array(studioPostStatusSchema).max(10).default([]),
      ...pageShape,
    }, async (args) => {
      const page = await route(call, studioPosts, '/api/post-studio/posts', {
        view: args.view, status: args.status, limit: args.limit, cursor: args.cursor,
      }) as StudioPage<StudioPost>;
      const photos = await photosOf(call, page.items.map((post) => post.imageAssetIds));
      return { ...page, items: page.items.map((post, index) => ({ ...post, photos: photos[index] })) };
    }),
    tool('run_get', 'One Post Studio run: its status and credit cost.', {
      id: z.string().uuid().describe('Run id from writers_list or a run result.'),
    }, (args) => route(call, (request) => studioRun(request, { params: Promise.resolve({ id: args.id }) }),
      `/api/post-studio/runs/${args.id}`)),
    tool('feeds_list', 'Engage feeds and the feed presets.', {}, () =>
      route(call, feedsList, '/api/feeds')),
    tool('mentions_list', 'Mentions of your account and replies to you, newest first, from stored data: the tool for any question about mentions (who mentioned you, mentions in the last day or week). Each mention has its age ("16 h ago"). Pass since_hours for "the last N hours": the server keeps only mentions posted in that window. Paged (up to 30 per page). Reads stored data only: no X call. Use posts_list only for your own posts.', {
      limit: z.number().int().min(1).max(30).default(20),
      cursor: z.string().min(1).max(2048).optional(),
      since_hours: z.number().int().min(1).max(168).optional().describe('Only mentions posted within this many hours before now, 1 to 168 (24 for the last day).'),
    }, async (args) => {
      const sync = await refreshMentionsForChat(call);
      const nowMs = Date.now();
      const sinceMs = windowStartOf(args.since_hours, nowMs);
      let page = await route(call, mentions, '/api/replies', { limit: args.limit, cursor: args.cursor }) as RepliesInboxResponse;
      const roots = [...page.roots];
      for (let read = 1; read < WINDOW_PAGES && reachesWindow(page, sinceMs); read++) {
        page = await route(call, mentions, '/api/replies', { limit: args.limit, cursor: page.cursor ?? undefined }) as RepliesInboxResponse;
        roots.push(...page.roots);
      }
      const shaped = { ...page, roots: windowedRoots({ ...page, roots }, sinceMs, nowMs) };
      return sync === null ? shaped : { ...shaped, sync };
    }),
    tool('my_replies_list', 'Your own replies, with the parent post and author where already known. Paged. Reads stored data only.', pageShape, (args) =>
      myReplies(call, args)),
    tool('analytics_overview', 'X analytics overview for a period.', periodShape, (args) =>
      route(call, analyticsOverview, '/api/x-analytics/overview', { period: args.period })),
    tool('analytics_series', 'X analytics daily series for one metric and source.', {
      ...periodShape,
      metric: z.string().min(1).max(40),
      source: z.enum(['published', 'tracked', 'merged']),
    }, (args) => route(call, analyticsSeries, '/api/x-analytics/series', {
      period: args.period, metric: args.metric, source: args.source,
    })),
    tool('analytics_posts', 'X analytics per post for a period, paged. Sort by views to find the most viewed posts first.',
      { ...periodShape, ...pageShape, sort: z.enum(POST_SORTS).default('recent').describe('recent (newest first, default), or a metric, most first: views, likes, replies, reposts, bookmarks, interactions.') },
      (args) => route(call, analyticsPosts, '/api/x-analytics/posts', { period: args.period, limit: args.limit, cursor: args.cursor, sort: args.sort })),
  ];
}



async function productsOf(call: McpCall) {
  const rows = await listRows(call.projectId, true);
  return rows.map((row) => {
    const product = toProduct(row);
    return {
      id: product.id, name: product.name, url: product.url, main: product.main, description: product.description,
      audience: product.audience, problem: product.problem, updates: product.updates, alwaysLink: product.alwaysLink,
      readStatus: product.readStatus,
    };
  });
}

/** The key's user's workspace and connected X account: the scope the stored Replies, Authors and Home reads use. */
export async function connectedAccountOf(call: McpCall): Promise<RepliesAccountContext> {
  const resolution = await resolveExtensionRepliesAccount({ id: call.userId, app_metadata: {} });
  if (resolution.kind === 'unavailable') throw new McpToolError('unavailable', 'PostMine could not answer this request right now.', 'Try again in a minute.');
  if (resolution.kind !== 'connected') throw mcpErrorFromRoute(403, { error: resolution.kind });
  return resolution.account;
}

/** The account's own replies from the stored projection only. Never the metered route. */
async function myReplies(call: McpCall, args: { limit: number; cursor?: string }): Promise<unknown> {
  const account = await connectedAccountOf(call);
  const admin = createAdminSupabase();
  const params = new URLSearchParams({ limit: String(args.limit) });
  if (args.cursor !== undefined) params.set('cursor', args.cursor);
  const page = await readMyRepliesPage({
    admin, account, params, now: new Date(),
    authorsFor: async (posts) => storedMyReplyAuthors(admin, account, posts),
  });
  if (page.status !== 200) throw mcpErrorFromRoute(page.status, page.body);
  return page.body;
}
