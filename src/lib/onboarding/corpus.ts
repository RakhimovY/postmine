import 'server-only';
import { listOwnPosts, getOwnPostsCoverage } from '@/lib/x-analytics/store';
import { aboutYouWalk, type SnapshotWalk } from '@/lib/x-analytics/owner-quotas';
import type { OwnPost, OwnPostsCoverage } from '@/lib/x-analytics/types';
import { remainingBudget, type JobRpc } from './jobs';
import { aboutYouSelection } from './quality';
import type { Scope } from './types';

export const corpusStore = { listOwnPosts, getOwnPostsCoverage };
export type CorpusStore = typeof corpusStore;
export type Corpus = { posts: OwnPost[]; nextCursor: string | null; coverage: OwnPostsCoverage };
export const terminalCoverage = (status: Corpus['coverage']['status']) => ['complete', 'partial', 'unavailable'].includes(status);

/** Never checkpoint raw own text. Restart the bounded read if a page belongs to a new version. */
export async function readCorpus(scope: Scope, deadline: number, store: CorpusStore = corpusStore, firstPortion = false): Promise<Corpus> {
  const key = { workspaceId: scope.workspaceId, xUserId: scope.xUserId };
  let posts: Corpus['posts'] = [];
  let cursor: string | undefined;
  let version: number | undefined;
  while (Date.now() < deadline) {
    const page = await store.listOwnPosts({ ...key, kinds: ['original', 'quote', 'reply'], limit: Math.min(50, 100 - posts.length), cursor });
    if (version !== undefined && version !== page.coverage.corpusVersion) {
      posts = []; cursor = undefined; version = undefined;
      continue;
    }
    version = page.coverage.corpusVersion;
    posts.push(...page.posts.slice(0, 100 - posts.length));
    if (firstPortion || !page.nextCursor || posts.length === 100) return { posts, nextCursor: firstPortion ? page.nextCursor : null, coverage: page.coverage };
    cursor = page.nextCursor;
  }
  throw new Error('corpus_read_deadline');
}

/** The About You wait: the one bounded acquisition. The early draft and the final draft both use it. */
export const EARLY_DRAFT_WAIT_MS = 8_000;
const EARLY_DRAFT_POLL_INTERVAL_MS = 250;



export async function readEarlyDraftCorpus(scope: Scope, deadline: number, first: Corpus, bio: string, store: CorpusStore = corpusStore): Promise<{ posts: OwnPost[]; corpusVersion: number }> {
  const key = { workspaceId: scope.workspaceId, xUserId: scope.xUserId };
  const until = Math.min(Date.now() + EARLY_DRAFT_WAIT_MS, deadline);
  let latest: { posts: OwnPost[]; corpusVersion: number } | null = null;
  while (Date.now() < until) {
    let walk: SnapshotWalk | null;
    try {
      walk = await aboutYouWalk(store.listOwnPosts, key, until);
    } catch {
      break;
    }
    if (!walk) break;
    const selection = aboutYouSelection(bio, walk.rows);
    latest = { posts: selection.posts, corpusVersion: walk.corpusVersion };
    if (selection.met) break;
    const pause = Promise.withResolvers<void>();
    setTimeout(pause.resolve, Math.min(EARLY_DRAFT_POLL_INTERVAL_MS, until - Date.now()));
    await pause.promise;
  }
  if (latest) return latest;
  return { posts: aboutYouSelection(bio, first.posts).posts, corpusVersion: first.coverage.corpusVersion };
}

/** Coverage observation is DB-only and ends before the lease does; only POST start resumes it. */
export async function observeCorpus(job: JobRpc, scope: Scope, deadline: number, final: boolean, store: CorpusStore = corpusStore): Promise<Corpus | null> {
  while (Date.now() < deadline - 1000) {
    await remainingBudget(job, deadline);
    const coverage = await store.getOwnPostsCoverage({ workspaceId: scope.workspaceId, xUserId: scope.xUserId });
    if (!(await job('coverage', { coverage })).live) return null;
    if (terminalCoverage(coverage.status) || (!final && coverage.storedCount > 0)) {
      const corpus = await readCorpus(scope, deadline, store, !final);
      if ((!final && corpus.posts.length) || terminalCoverage(corpus.coverage.status)) return corpus;
    }
    const wait = Promise.withResolvers<void>();
    setTimeout(wait.resolve, Math.min(1000, Math.max(0, deadline - Date.now() - 1000)));
    await wait.promise;
  }
  await job('finish', { status: 'pending', code: 'corpus_collecting' });
  return null;
}
