import { z } from 'zod';
import { analyseAuthor, bangerSearch, daysReadOf, uniquePosts, type AuthorRead } from '@/lib/post-studio/author-analysis';
import { readAuthorForAnalysis, type AuthorReadFailure } from '@/lib/post-studio/author-read';
import type { RepliesAccountContext } from '@/lib/replies/sync';
import { xRefreshDailyLeft, xRefreshDailyRefusal } from '@/lib/x-read-budget';
import { mcpErrorFromRoute, McpToolError } from './errors';
import { connectedAccountOf, tool, type McpCall, type McpToolRegistration } from './tools';




const handleShape = z.string().regex(/^@?\w{1,15}$/).describe('An X handle, 1 to 15 letters, digits or underscores, with or without @.');
const clean = (handle: string) => handle.replace(/^@/, '');

function readFailure(failure: AuthorReadFailure, handle: string): McpToolError {
  if (failure === 'not_found') return new McpToolError('author_not_found', `There is no X account @${handle}.`, 'Check the handle, then retry.');
  if (failure === 'suspended' || failure === 'protected') {
    return new McpToolError('author_unavailable', `@${handle} is ${failure} on X, so its posts cannot be read.`, 'Pick another author, then retry.');
  }
  if (failure === 'budget') return new McpToolError('x_budget_capped', 'PostMine has reached its X read cap for now.', 'Try again later.');
  return new McpToolError('unavailable', 'PostMine could not read that author right now.', 'Try again in a minute.');
}

/** One author's read: from the cache, or from X after the daily unit is spent. A refused unit makes no X call. */
async function readOne(call: McpCall, account: RepliesAccountContext, handle: string, tool: 'author_analysis' | 'bangers_search'): Promise<AuthorRead & { fromCache: boolean }> {
  const result = await readAuthorForAnalysis({
    handle, tool,
    scope: { workspaceId: account.workspaceId, userId: account.userId, xAccountId: account.xAccountId },
    beforeRead: async () => {
      const refusal = await xRefreshDailyRefusal('authors', call.userId);
      if (refusal) throw mcpErrorFromRoute(refusal.status, await refusal.json());
    },
  });
  if (!result.ok) throw readFailure(result.failure, handle);
  return { ...result.read, posts: uniquePosts(result.read.posts), fromCache: result.fromCache };
}

export function mcpAuthorTools(call: McpCall): McpToolRegistration[] {
  return [
    tool('author_analysis', 'Analyse up to 30 days of one X author\'s public originals (coverage.daysRead, numbersCover). All count for posts per day, media share and coverage. Median and rankings use only measured views, including zero. With none, medianViews is null and lists are empty. Missing likes are null. Top posts and bangers (at least 3x a positive median) include links. fromCache and readAt show 12h cache use. Only fresh reads count toward 20 author reads/day. dailyLimit shows reads left and reset time.', {
      handle: handleShape,
    }, async (args) => {
      const account = await connectedAccountOf(call);
      const read = await readOne(call, account, clean(args.handle), 'author_analysis');
      return { ...analyseAuthor(read, new Date()), readAt: read.readAt, fromCache: read.fromCache,
        dailyLimit: await xRefreshDailyLeft('authors', call.userId) };
    }),
    tool('bangers_search', 'Rank linked originals from up to 5 X authors over 1 to 30 days, strongest first. Median and rankings use only measured views, including zero. Missing likes are null. Strength is views divided by each author\'s median over authors[].daysRead (up to 30). The days filter only narrows results. At median 0, positive views score 1 and zero scores 0. Bangers score at least 3 before rounding. authors[] shows fromCache and readAt. Cache lasts 12h. Each fresh author read uses 1 of 20 per day. dailyLimit shows reads left and reset time.', {
      handles: z.array(handleShape).min(1).max(5).describe('1 to 5 X handles.'),
      days: z.number().int().min(1).max(30).default(30).describe('Posts from the last 1 to 30 days (default 30).'),
    }, async (args) => {
      const account = await connectedAccountOf(call);
      const handles = [...new Map(args.handles.map((handle) => [clean(handle).toLowerCase(), clean(handle)])).values()];
      const reads: Array<AuthorRead & { fromCache: boolean }> = [];
      for (const handle of handles) reads.push(await readOne(call, account, handle, 'bangers_search'));
      const now = new Date();
      return { posts: bangerSearch(reads, now, args.days),
        authors: reads.map((read) => ({ handle: read.handle, name: read.name, avatarUrl: read.avatarUrl, fromCache: read.fromCache, readAt: read.readAt, daysRead: daysReadOf(read, now) })),
        numbersCover: 'Each post\'s strength uses its author\'s median of measured views over the days read (authors[].daysRead, 30 at most).',
        dailyLimit: await xRefreshDailyLeft('authors', call.userId) };
    }),
  ];
}
