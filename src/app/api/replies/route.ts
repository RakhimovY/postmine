


import {
  DEFAULT_INBOX_QUERY,
  decodeInboxCursor,
  readRepliesInbox,
} from '@/lib/replies/inbox';
import { resolveRepliesAccount } from '@/lib/replies/server';
import { requireExtensionRequestUser } from '@/lib/auth/extension-server-auth';
import type {
  RepliesInboxResponse,
  RepliesPeriod,
  RepliesSort,
  RepliesSource,
  RepliesStatusFilter,
} from '@/lib/replies/contract';
import { createAdminSupabase } from '@/lib/services/supabase';

const SOURCES: ReadonlySet<string> = new Set(['all', 'mine', 'other']);
const STATUSES: ReadonlySet<string> = new Set(['needs', 'replied', 'all']);
const PERIODS: ReadonlySet<string> = new Set(['today', '7d', '30d', 'all']);
const SORTS: ReadonlySet<string> = new Set(['newest', 'oldest', 'most_viewed', 'most_liked']);

function emptyResponse(state: RepliesInboxResponse['state']): RepliesInboxResponse {
  return {
    state,
    roots: [],
    cursor: null,
    skippedAuthorCount: 0,
    scopeTotal: 0,
    total: 0,
    coverage: {
      lastSuccessfulSyncAt: null,
      loadedFrom: null,
      loadedTo: null,
      complete: false,
      gaps: [],
      outgoingCoverageComplete: false,
      budgetPaused: false,
      pendingSync: false,
    },
  };
}

export async function GET(request: Request): Promise<Response> {
  const auth = request.headers.has('authorization') ? await requireExtensionRequestUser(request) : null;
  if (auth?.response) return auth.response;
  const resolution = await resolveRepliesAccount(auth?.user);
  if (resolution.kind === 'unauthorized') {
    return Response.json({ error: 'unauthorized' }, { status: 401 });
  }
  if (resolution.kind !== 'connected') {
    const state = resolution.kind === 'reconnect_required' ? 'reconnect_required' : 'never_connected';
    return Response.json(emptyResponse(state));
  }

  const url = new URL(request.url);
  // The Mentions filters: non-negative minimums (a missing or invalid value is no filter) and verified only (`verifiedOnly=1`).
  const minimum = (name: string) => {
    const value = Number(url.searchParams.get(name));
    return Number.isFinite(value) && value > 0 ? Math.trunc(value) : 0;
  };
  const mention = {
    minLikes: minimum('minLikes'), minRetweets: minimum('minRetweets'), minViews: minimum('minViews'), minFollowers: minimum('minFollowers'),
    verifiedOnly: url.searchParams.get('verifiedOnly') === '1',
  };
  const source = url.searchParams.get('source');
  const status = url.searchParams.get('status');
  const period = url.searchParams.get('period');
  const sort = url.searchParams.get('sort');
  const limitRaw = Number(url.searchParams.get('limit') ?? DEFAULT_INBOX_QUERY.limit);
  const cursor = url.searchParams.get('cursor');

  if (cursor !== null && decodeInboxCursor(cursor) === null) {
    return Response.json({ error: 'invalid_cursor' }, { status: 400 });
  }

  const response = await readRepliesInbox(
    { admin: createAdminSupabase(), now: () => new Date() },
    {
      workspaceId: resolution.account.workspaceId,
      userId: resolution.account.userId,
      xAccountId: resolution.account.xAccountId,
    },
    { connected: true, reconnectRequired: false },
    {
      source: (source && SOURCES.has(source) ? source : DEFAULT_INBOX_QUERY.source) as RepliesSource,
      status: (status && STATUSES.has(status) ? status : DEFAULT_INBOX_QUERY.status) as RepliesStatusFilter,
      period: (period && PERIODS.has(period) ? period : DEFAULT_INBOX_QUERY.period) as RepliesPeriod,
      sort: (sort && SORTS.has(sort) ? sort : DEFAULT_INBOX_QUERY.sort) as RepliesSort,
      query: url.searchParams.get('query'),
      cursor,
      limit: Number.isFinite(limitRaw) ? Math.trunc(limitRaw) : DEFAULT_INBOX_QUERY.limit,
      tz: url.searchParams.get('tz'),
      mention,
    },
  );
  return Response.json(response);
}
