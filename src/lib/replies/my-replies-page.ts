import 'server-only';
import { getDefaultWorkspace } from '@/lib/workspace';
import { listPeriodPosts } from '@/lib/x-analytics/aggregates';
import { getOwnPostsCoverage } from '@/lib/x-analytics/store';
import type { OwnPost } from '@/lib/x-analytics/types';
import {
  encodeMyRepliesCursor, mapMyReply, myRepliesPeriod, parentAuthorsOf, parseMyRepliesQuery, readMyReplyParentPosts,
  type ParentAuthor,
} from './my-replies';
import * as store from './store';
import type { AdminClient, RepliesScope } from './store';



export async function readMyRepliesPage(input: {
  admin: AdminClient;
  account: RepliesScope;
  params: URLSearchParams;
  now: Date;
  authorsFor: (posts: OwnPost[]) => Promise<ReadonlyMap<string, ParentAuthor>>;
}): Promise<{ status: 200 | 409; body: Record<string, unknown> }> {
  const { admin, account } = input;
  const { sort, limit, cursor } = parseMyRepliesQuery(input.params);
  const scope = { workspaceId: account.workspaceId, xUserId: account.xAccountId };
  let period: { kind: 'range'; from: string; to: string };
  if (cursor) {
    period = { kind: 'range', from: cursor.from, to: cursor.to };
  } else {
    const coverage = await getOwnPostsCoverage(scope);
    if (coverage.from === null) return { status: 200, body: { replies: [], nextCursor: null, coverage } };
    const workspace = await getDefaultWorkspace(account.userId);
    period = myRepliesPeriod(coverage.from, input.now, workspace.timezone);
  }
  const page = await listPeriodPosts({ ...scope, kinds: ['reply'], period, sort, limit, cursor: cursor?.inner });
  if ('error' in page) return { status: 409, body: page };
  const authors = await input.authorsFor(page.posts);
  const parents = await readMyReplyParentPosts(admin, account, page.posts);
  return {
    status: 200,
    body: {
      replies: page.posts.map((post) => mapMyReply(post, authors, parents)),
      nextCursor: page.nextCursor === null ? null : encodeMyRepliesCursor({ v: 1, sort, from: period.from, to: period.to, inner: page.nextCursor }),
      coverage: page.coverage,
    },
  };
}

/** The parent authors already cached for these replies. A read only: no lookup, no X call, no spend. */
export async function storedMyReplyAuthors(admin: AdminClient, scope: RepliesScope, posts: OwnPost[]): Promise<Map<string, ParentAuthor>> {
  const ids = [...new Set(posts.flatMap((post) => post.inReplyToUserId === null ? [] : [post.inReplyToUserId]))];
  if (ids.length === 0) return new Map();
  return parentAuthorsOf(await store.selectAuthorRows(admin, scope, ids));
}
