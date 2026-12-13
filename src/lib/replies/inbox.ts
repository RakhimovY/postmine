


import 'server-only';

import type {
  ReplyAuthor,
  ReplyBranch,
  ReplyMessage,
  ReplyMetrics,
  ReplyRootGroup,
  RepliesCoverage,
  RepliesInboxResponse,
  RepliesInboxState,
  RepliesPeriod,
  RepliesSort,
  RepliesSource,
  RepliesMentionFilters,
  RepliesStatusFilter,
  ResponseObservation,
  SendEligibility,
} from './contract';
import { isValidTimeZone, firstInstantOfLocalDate, localDateParts } from '@/lib/posts/schedule-plan';
import { isAddressedToAccount, resolveRootGroupId } from './membership';
import { mentionsCoverageFresh } from './mentions-freshness';
import * as store from './store';
import { authorFrom, metricsFrom, mediaFrom, urlEntitiesFrom, textFrom, quotedPostIdFrom } from './post-presentation';

export interface RepliesInboxQuery {
  source: RepliesSource;
  status: RepliesStatusFilter;
  period: RepliesPeriod;
  sort: RepliesSort;
  query: string | null;
  cursor: string | null;
  limit: number;
  

  tz?: string | null;
  /** The Mentions filters (min likes/reposts/views/followers, verified only); absent means no filter. */
  mention?: RepliesMentionFilters;
}

export const DEFAULT_INBOX_QUERY: RepliesInboxQuery = {
  source: 'all',
  status: 'needs',
  period: '7d',
  sort: 'newest',
  query: null,
  cursor: null,
  limit: 20,
};

export const INBOX_LIMIT_MAX = 30;

 
export interface RepliesConnectionState {
  connected: boolean;
  reconnectRequired: boolean;
}

export interface RepliesInboxDeps {
  admin: store.AdminClient;
  now: () => Date;
}

const MAX_ANCESTOR_DEPTH = 50;

const UNKNOWN_AUTHOR: ReplyAuthor = { id: 'unknown', name: null, username: null, avatarUrl: null, identityState: 'unavailable', followersCount: null, verified: null };

export function messageFromPost(
  row: store.PostRow | undefined,
  xPostId: string,
  authorRows: Map<string, store.AuthorRow>,
  connectedXUserId: string,
): ReplyMessage {
  if (!row) {
    // Unknown root/ancestor: an unavailable-context placeholder, never invented text.
    return {
      id: xPostId,
      parentId: null,
      author: UNKNOWN_AUTHOR,
      text: null,
      createdAt: null,
      availability: 'unavailable',
      isOurs: false,
      isTarget: false,
      responseObservation: null,
      eligibility: null,
      metrics: null,
    };
  }
  const isOurs = row.author_id === connectedXUserId;
  return {
    id: row.x_post_id,
    parentId: row.immediate_parent_id,
     
    // same unknown-author placeholder as a post that was never stored.
    author: row.author_id === null ? UNKNOWN_AUTHOR : authorFrom(authorRows.get(row.author_id), row.author_id),
    text: textFrom(row),
    createdAt: row.created_at_x,
    availability: row.availability,
    isOurs,
    isTarget: false,
    responseObservation: null,
    eligibility: null,
    metrics: metricsFrom(row),
     
    media: mediaFrom(row),
     
    urlEntities: urlEntitiesFrom(row),
     
    quotedPostId: quotedPostIdFrom(row),
  };
}

/** Encode a stable keyset cursor: the last card's rank and target id (one card = one mention). */
export function encodeInboxCursor(rankKey: string, targetId: string): string {
  return Buffer.from(JSON.stringify({ k: rankKey, id: targetId }), 'utf8').toString('base64url');
}

export function decodeInboxCursor(cursor: string): { rankKey: string; targetId: string } | null {
  try {
    const parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as { k?: unknown; id?: unknown };
    if (typeof parsed.k !== 'string' || typeof parsed.id !== 'string') return null;
    return { rankKey: parsed.k, targetId: parsed.id };
  } catch {
    return null;
  }
}

function periodStartMs(period: RepliesPeriod, now: Date, tz: string | null | undefined): number | null {
  if (period === 'all') return null;
  if (period === 'today') {
    // Spec 6: the start of the USER'S LOCAL calendar day converted to UTC - not rolling 24h
    // and not the UTC calendar day. UTC falls back when tz is absent or invalid.
    if (tz && isValidTimeZone(tz)) {
      const localMidnight = firstInstantOfLocalDate(tz, localDateParts(tz, now.getTime()));
      if (localMidnight !== null) return localMidnight;
    }
    return Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  }
  const days = period === '7d' ? 7 : 30;
  return now.getTime() - days * 24 * 60 * 60 * 1000;
}

function targetMatchesText(
  branch: { targetText: string | null; ancestorTexts: Array<string | null> },
  rootText: string | null,
  needle: string,
): boolean {
  const lower = needle.toLowerCase();
  if (branch.targetText?.toLowerCase().includes(lower)) return true;
  if (rootText?.toLowerCase().includes(lower)) return true;
  return branch.ancestorTexts.some((text) => text?.toLowerCase().includes(lower) === true);
}

interface SortKeyValue {
  /** DESC-sortable comparable string ('0...' ranks after every '1...' value). */
  key: string;
}

function branchSortKey(createdAt: string | null, metric: 'views' | 'likes', metrics: ReplyMetrics | null, sort: RepliesSort): SortKeyValue {
  if (sort === 'newest' || sort === 'oldest') {
    // Missing instants sort as the epoch (oldest end) - stable ties break by id downstream.
    return { key: createdAt ?? '1970-01-01T00:00:00.000Z' };
  }
  const value = metrics ? metrics[metric] : null;
  if (value === null || value === undefined) return { key: '0' };
  // 18-digit zero pad keeps lexicographic order == numeric order for any realistic count.
  return { key: `1${String(Math.trunc(value)).padStart(18, '0')}` };
}

function compareForSort(a: string, b: string, sort: RepliesSort): number {
  const direction = sort === 'oldest' ? 1 : -1; // newest/most_* are descending
  if (a === b) return 0;
  return a < b ? -direction : direction;
}

/** The Mentions filters for one card: a zero minimum is no filter; a missing count fails any positive minimum (the client rule). */
export function passesMentionFilters(target: ReplyMessage, filters: RepliesMentionFilters | undefined): boolean {
  if (!filters) return true;
  const atLeast = (value: number | null | undefined, minimum: number) => minimum === 0 || (value != null && value >= minimum);
  return atLeast(target.metrics?.likes, filters.minLikes)
    && atLeast(target.metrics?.reposts, filters.minRetweets)
    && atLeast(target.metrics?.views, filters.minViews)
    && atLeast(target.author.followersCount, filters.minFollowers)
    && (!filters.verifiedOnly || target.author.verified === true);
}

export async function readRepliesInbox(
  deps: RepliesInboxDeps,
  account: { workspaceId: string; userId: string; xAccountId: string },
  connection: RepliesConnectionState,
  query: RepliesInboxQuery,
): Promise<RepliesInboxResponse> {
  const scope: store.RepliesScope = {
    workspaceId: account.workspaceId,
    userId: account.userId,
    xAccountId: account.xAccountId,
  };
  const now = deps.now();

  if (!connection.connected || connection.reconnectRequired) {
    return {
      state: connection.connected ? 'reconnect_required' : 'never_connected',
      roots: [],
      cursor: null,
      coverage: emptyCoverage(),
      skippedAuthorCount: 0,
      scopeTotal: 0,
      total: 0,
    };
  }

  const [targets, activeJob, latestIncomingJob, latestOutgoingJob, incomingCertified, outgoingCoverage, pausedCheckpoint, outgoingCheckpoint, runGate, skippedAuthors] = await Promise.all([
     
    // lane. Both classes share the tenant triple, so grouping, sorting and the keyset cursor see
    // one stable merged set with no schema change.
    store.selectInboxTargets(deps.admin, scope, query.source === 'all' ? ['mine', 'other'] : [query.source]),
    store.selectActiveJob(deps.admin, scope),
    store.selectLatestJob(deps.admin, scope, 'incoming'),
    store.selectLatestJob(deps.admin, scope, 'outgoing'),
     
    // still contains an unresolved error/budget hole is NOT complete, however the last
    // commit flagged it.
    store.readLaneCertification(deps.admin, scope, 'incoming'),
    store.readLaneCertification(deps.admin, scope, 'outgoing'),
    store.selectLatestCheckpoint(deps.admin, scope, 'incoming'),
    store.selectLatestCheckpoint(deps.admin, scope, 'outgoing'),
     
    store.selectProviderRunGate(deps.admin, scope),
    store.selectSkippedAuthors(deps.admin, scope),
  ]);
   
  // Stale coverage is reported incomplete (never "complete" for a range that ended long ago).
  const incomingCoverage: store.LaneCertification = mentionsCoverageFresh(incomingCertified.coverage?.covered_to ?? null, now.getTime())
    ? incomingCertified
    : { ...incomingCertified, complete: false };

   
  // auto-run lease - the same rule the sync status reports, so a reload during the first
  // slice sees the run (skeleton / adoption) instead of "nothing pending". An expired lease
  // (a crashed holder) is not running.
  const leaseUntil = runGate?.auto_run_claimed_until ?? null;
  const syncRunning = activeJob !== null || (leaseUntil !== null && Date.parse(leaseUntil) > now.getTime());

  // Lane-scoped outcomes: each lane's failure/pause lives in ITS latest job/checkpoint,
  // so an incoming failure is never hidden behind a newer successful outgoing run.
  const failureFlag = latestIncomingJob?.status === 'failed' || latestOutgoingJob?.status === 'failed';
   
  // an official budget pause (`store.isBudgetPause`) - projects as `budget_paused`. A neutral
  // provider pause (time slice, standing rate limit) owes a continuation and a wire pause is not
  // a spend stop: both are the ordinary filling/partial state - skeleton with zero rows, real
  // cards otherwise - never the budget block.
  const budgetPausedFlag = store.isBudgetPause(pausedCheckpoint) || store.isBudgetPause(outgoingCheckpoint);

  if (targets.length === 0) {
    let state: RepliesInboxState;
     
    // `initial_sync` - a running job must never mask a known failure behind an endless
    // skeleton (Preview QA: fifteen hours of skeleton over a dead-lease failure).
    if (budgetPausedFlag) state = 'budget_paused';
    else if (failureFlag) state = 'sync_error';
    else if (syncRunning && incomingCoverage.coverage?.last_successful_sync_at == null) state = 'initial_sync';
    else state = incomingCoverage.complete ? 'empty' : 'partial_zero';
    return {
      state,
      roots: [],
      cursor: null,
      coverage: coverageOf(null, targets, incomingCoverage, outgoingCoverage, budgetPausedFlag, syncRunning),
      skippedAuthorCount: skippedAuthors.size,
      scopeTotal: 0,
      total: 0,
    };
  }

  const targetIds = targets.map((target) => target.x_post_id);
  const [postRows, evidence] = await Promise.all([
    store.selectPostRows(deps.admin, scope, [
      ...targetIds,
      ...targets.flatMap((target) => (target.root_id ? [target.root_id] : [])),
    ]),
    store.selectResponseEvidence(deps.admin, scope),
  ]);

  // Level-by-level ancestor frontier across ALL branches (batched selects, capped depth).
   
  // row - skipping them severed every branch that shared such an ancestor above it (their
  // higher ancestors were never selected, so the chain walk below stopped early).
  const combined = postRows;
  const seen = new Set<string>([...postRows.keys()]);
  const frontierSet = new Set<string>();
  for (const row of postRows.values()) {
    const parent = row.immediate_parent_id;
    if (parent && !seen.has(parent)) {
      seen.add(parent);
      frontierSet.add(parent);
    }
  }
  let frontier = [...frontierSet];
  for (let depth = 0; depth < MAX_ANCESTOR_DEPTH && frontier.length > 0; depth += 1) {
    const rows = await store.selectPostRows(deps.admin, scope, frontier);
    const next = new Set<string>();
    for (const row of rows.values()) {
      combined.set(row.x_post_id, row);
      seen.add(row.x_post_id);
      const parent = row.immediate_parent_id;
      if (parent && !seen.has(parent)) {
        seen.add(parent);
        next.add(parent);
      }
    }
    frontier = [...next];
  }

  const authorIdSet = new Set<string>();
   
  for (const row of combined.values()) if (row.author_id !== null) authorIdSet.add(row.author_id);
  const confirmedAnswerByTarget = new Map<string, string>();
  for (const row of evidence) {
    if (row.state === 'confirmed') confirmedAnswerByTarget.set(row.target_post_id, row.our_post_id);
  }
  const missingAnswerIds = [...new Set(confirmedAnswerByTarget.values())].filter((id) => !combined.has(id));
  const [authorRows, answerRows] = await Promise.all([
    store.selectAuthorRows(deps.admin, scope, [...authorIdSet]),
    store.selectPostRows(deps.admin, scope, missingAnswerIds),
  ]);

  // ── branch assembly + scope filters ──────────────────────────────────────────
  const startMs = periodStartMs(query.period, now, query.tz);
  interface CandidateBranch {
    target: store.InboxTargetRow;
    targetPost: store.PostRow | undefined;
    ancestors: ReplyMessage[];
    contextOnly: boolean;
  }
  const candidatesByRoot = new Map<string, CandidateBranch[]>();

  for (const target of targets) {
    const targetPost = postRows.get(target.x_post_id);
    if (targetPost?.author_id && skippedAuthors.has(targetPost.author_id)) continue;
    const createdAtMs = targetPost?.created_at_x ? Date.parse(targetPost.created_at_x) : null;
    if (startMs !== null && (createdAtMs === null || createdAtMs < startMs)) continue;

    // Walk up to the root through immediate_parent_id; chronological = root-first.
    const chain: store.PostRow[] = [];
    let cursor: string | null = targetPost?.immediate_parent_id ?? null;
    const walked = new Set<string>([target.x_post_id]);
    const expectedRoot = target.root_id ?? targetPost?.conversation_id ?? null;
    let cycle = false;
    while (cursor) {
      if (walked.has(cursor) || chain.length >= MAX_ANCESTOR_DEPTH) {
        cycle = true;
        break;
      }
      walked.add(cursor);
      const row = combined.get(cursor);
      if (!row) break;
       
      // not absent - it ends the walk as an honest gap (like a missing row) and renders,
      // instead of reading as a false root that would hide the whole branch.
      if (row.availability !== 'available' && row.immediate_parent_id === null && row.x_post_id !== expectedRoot) {
        chain.push(row);
        break;
      }
      if (expectedRoot && ((row.conversation_id !== null && row.conversation_id !== expectedRoot)
        || (row.immediate_parent_id === null && row.x_post_id !== expectedRoot))) {
        cycle = true;
        break;
      }
      chain.push(row);
      cursor = row.immediate_parent_id;
    }
    if (cycle) continue; // inconsistent edge: skip rather than render a false graph
    // The walk built the chain target-first; ONE reverse makes it chronological
    // root-first (contract ReplyBranch). The old second reverse below re-inverted the
    // already-reversed chain and shipped ancestors newest-first.
    chain.reverse();

    const rootId = target.root_id
      ?? (targetPost && store.hasKnownAuthor(targetPost) ? resolveRootGroupId({
        xPostId: targetPost.x_post_id,
        authorId: targetPost.author_id,
        text: targetPost.text ?? '',
        noteText: null,
        createdAt: targetPost.created_at_x,
        conversationId: targetPost.conversation_id,
        immediateParentId: targetPost.immediate_parent_id,
        referencedPosts: [],
        mentionUserIds: targetPost.mention_user_ids ?? [],
        inReplyToUserId: null,
        editHistoryTweetIds: [],
        metrics: { views: null, likes: null, replies: null, saved: null, reposts: null, quotes: null },
        replySettings: null,
        media: [],
        availability: targetPost.availability,
      }) : null)
      ?? target.x_post_id;

    const group = candidatesByRoot.get(rootId) ?? [];
    // Root excluded, chronological (root-first) inside the branch (contract ReplyBranch).
    const ancestorMessages = chain
      .filter((row) => row.x_post_id !== rootId)
      .map((row) => withTargetFlags(messageFromPost(row, row.x_post_id, authorRows, account.xAccountId), false, null, null));
     
    // content (third-party-to-third-party under the root, e.g. a legacy admitted row) is
    // conversation context, never an actionable reply target. The parent author is the
    // stored walk's last hop; when the immediate parent IS the root, the root row carries
    // the authorship.
    const immediateParentId = targetPost?.immediate_parent_id ?? null;
     
    // canon falls back to the target's own in_reply_to_user_id.
    const parentAuthorId = immediateParentId === null
      ? null
      : immediateParentId === rootId
        ? combined.get(rootId)?.author_id ?? null
        : chain.length > 0 && chain[chain.length - 1].x_post_id === immediateParentId
          ? chain[chain.length - 1].author_id
          : null;
    const contextOnly = targetPost && store.hasKnownAuthor(targetPost)
      ? !isAddressedToAccount(
        {
          authorId: targetPost.author_id,
          mentionUserIds: targetPost.mention_user_ids ?? [],
          inReplyToUserId: targetPost.in_reply_to_user_id,
          immediateParentId,
        },
        { connectedXUserId: account.xAccountId, parentAuthorId },
      )
      : false;
    group.push({ target, targetPost, ancestors: ancestorMessages, contextOnly });
    candidatesByRoot.set(rootId, group);
  }

  const needle = query.query?.trim() ?? '';
  const groups: ReplyRootGroup[] = [];
  for (const [rootId, branches] of candidatesByRoot) {
    const rootRow = rootId ? combined.get(rootId) : undefined;
    const rootMessage = rootRow
      ? withTargetFlags(messageFromPost(rootRow, rootRow.x_post_id, authorRows, account.xAccountId), false, null, null)
      : withTargetFlags(messageFromPost(undefined, rootId, authorRows, account.xAccountId), false, null, null);

    const matching: ReplyBranch[] = [];
    let unansweredCount = 0;
    let countQualified = false;
    const perBranchSortKeys = new Map<string, string>();

    for (const branch of branches) {
      const targetPost = branch.targetPost;
      const targetMetrics = targetPost ? metricsFrom(targetPost) : null;
      const targetText = targetPost?.text ?? null;
      const status = branch.target.response_observation;
       
      // scope; they carry no actions and never enter the unanswered queue.
      const contextOnly = branch.contextOnly ?? false;

      // Search scope: target text, root text, or any ancestor text of THIS branch.
      if (needle.length > 0) {
        const matches = targetMatchesText(
          {
            targetText,
            ancestorTexts: branch.ancestors.map((message) => message.text),
          },
          rootRow?.text ?? null,
          needle,
        );
        if (!matches) continue;
      }

       
      // inspectable through the All-conversations filter. Evidence bytes are never touched.
      const dismissed = branch.target.manually_dismissed_at !== null;
      if (!contextOnly && dismissed && status !== 'answered' && query.status !== 'all') continue;

      // Unanswered scope counts BEFORE the status filter (independent, spec 11.2).
      if (!contextOnly && status !== 'answered' && !dismissed) {
        unansweredCount += 1;
        if (branch.target.observation_qualified) countQualified = true;
      }

      const includeBranch = contextOnly
        || query.status === 'all'
        || (query.status === 'needs' && status !== 'answered')
        || (query.status === 'replied' && status === 'answered');
      if (!includeBranch) continue;

      const targetMessage = withTargetFlags(
        messageFromPost(targetPost, branch.target.x_post_id, authorRows, account.xAccountId),
        !contextOnly,
        branch.target.response_observation,
        branch.target.eligibility,
      );
      const ourReplyId = confirmedAnswerByTarget.get(branch.target.x_post_id) ?? null;
      const ourReply = ourReplyId
        ? withTargetFlags(messageFromPost(combined.get(ourReplyId) ?? answerRows.get(ourReplyId), ourReplyId, authorRows, account.xAccountId), false, null, null)
        : null;

      matching.push({
        targetId: branch.target.x_post_id,
        ancestors: branch.ancestors,
        target: targetMessage,
        ourReply,
        manuallyDismissed: dismissed,
        contextOnly,
      });
      perBranchSortKeys.set(
        branch.target.x_post_id,
        branchSortKey(targetMessage.createdAt, query.sort === 'most_liked' ? 'likes' : 'views', targetMetrics, query.sort).key,
      );
    }

    if (matching.length === 0) continue;
    matching.sort((a, b) => {
      const keyA = perBranchSortKeys.get(a.targetId) ?? '0';
      const keyB = perBranchSortKeys.get(b.targetId) ?? '0';
      const byKey = compareForSort(keyA, keyB, query.sort);
      if (byKey !== 0) return byKey;
      return a.targetId < b.targetId ? -1 : 1; // stable tie: incoming timestamp + id
    });

    groups.push({
      rootId,
      root: rootMessage,
      source: query.source,
       
      // of one root shares the lane (the root author decides it), so the first target row
      // carries it for the group; the storage-level `unresolved` lane maps to null.
      lane: branches[0]?.target.lane === 'unresolved' ? null : branches[0]?.target.lane ?? null,
      // Root==target is a SET property (standalone mention), not a sort artifact: a newer
      // second branch under the same root must not hide it (R47 duplicate-root guard).
      rootIsTarget: matching.some((branch) => branch.targetId === rootId),
      unansweredCount,
      countQualified: countQualified || outgoingCoverage?.complete !== true,
      branches: matching,
      hasMoreBranches: false,
    });
  }

  // ── card ordering + keyset pagination ───────────────────────────────────────
  // A page is `limit` mention CARDS (one target branch each), newest-first across conversations, so a
  // root with many replies spans pages. Each page carries only its own branches, grouped by root.
  const cards = groups.flatMap((group) => group.branches.filter((branch) => passesMentionFilters(branch.target, query.mention)).map((branch) => ({
    rootId: group.rootId,
    targetId: branch.targetId,
    rank: branchSortKey(branch.target.createdAt, query.sort === 'most_liked' ? 'likes' : 'views', branch.target.metrics, query.sort).key,
  })));
  cards.sort((a, b) => compareForSort(a.rank, b.rank, query.sort) || (a.targetId < b.targetId ? -1 : 1));

  let start = 0;
  if (query.cursor) {
    const decoded = decodeInboxCursor(query.cursor);
    if (decoded) {
      const index = cards.findIndex((card) => card.targetId === decoded.targetId);
      // A cursor card that is gone resumes at the first card sorting after the cursor's (rank, id).
      const after = index !== -1 ? index + 1 : cards.findIndex((card) => (
        compareForSort(card.rank, decoded.rankKey, query.sort) || (card.targetId < decoded.targetId ? -1 : 1)) > 0);
      start = after === -1 ? cards.length : after;
    }
  }
  const limit = Math.max(1, Math.min(query.limit, INBOX_LIMIT_MAX));
  const pageCards = cards.slice(start, start + limit);
  const last = pageCards.at(-1);
  const cursor = last !== undefined && start + limit < cards.length
    ? encodeInboxCursor(last.rank, last.targetId)
    : null;

  // Page roots: only this page's branches, in card order; rootIsTarget is a property of the page.
  const pageIds = new Set(pageCards.map((card) => card.targetId));
  const firstCardOfRoot = new Map<string, number>();
  pageCards.forEach((card, index) => { if (!firstCardOfRoot.has(card.rootId)) firstCardOfRoot.set(card.rootId, index); });
  const pageGroups = groups
    .filter((group) => firstCardOfRoot.has(group.rootId))
    .map((group) => {
      const branches = group.branches.filter((branch) => pageIds.has(branch.targetId));
      return { ...group, branches, rootIsTarget: branches.some((branch) => branch.targetId === group.rootId) };
    })
    .sort((a, b) => (firstCardOfRoot.get(a.rootId) ?? 0) - (firstCardOfRoot.get(b.rootId) ?? 0));

  const state: RepliesInboxState = budgetPausedFlag
    ? 'budget_paused'
    : failureFlag
      ? 'stale_cache'
      : pageGroups.length === 0
        ? 'no_filter_matches'
        : 'ready';

  return {
    state,
    roots: pageGroups,
    cursor,
    coverage: coverageOf(postRows, targets, incomingCoverage, outgoingCoverage, budgetPausedFlag, syncRunning),
    skippedAuthorCount: skippedAuthors.size,
    scopeTotal: groups.reduce((count, group) => count + group.branches.length, 0),
    total: cards.length,
  };
}

function withTargetFlags(
  message: ReplyMessage,
  isTarget: boolean,
  observation: ResponseObservation | null,
  eligibility: SendEligibility | null,
): ReplyMessage {
  return {
    ...message,
    isTarget,
    responseObservation: isTarget ? observation : null,
    eligibility: isTarget ? eligibility : null,
  };
}

function emptyCoverage(): RepliesCoverage {
  return {
    lastSuccessfulSyncAt: null,
    loadedFrom: null,
    loadedTo: null,
    complete: false,
    gaps: [],
    outgoingCoverageComplete: false,
    budgetPaused: false,
    pendingSync: false,
  };
}

function coverageOf(
  posts: Map<string, store.PostRow> | null,
  targets: store.InboxTargetRow[],
  incomingCoverage: store.LaneCertification,
  outgoingCoverage: store.LaneCertification,
  budgetPaused: boolean,
  pendingSync: boolean,
): RepliesCoverage {
  let loadedFrom: string | null = null;
  let loadedTo: string | null = null;
  for (const target of targets) {
    const createdAt = posts?.get(target.x_post_id)?.created_at_x;
    if (!createdAt) continue;
    if (loadedFrom === null || createdAt < loadedFrom) loadedFrom = createdAt;
    if (loadedTo === null || createdAt > loadedTo) loadedTo = createdAt;
  }
  return {
    lastSuccessfulSyncAt: incomingCoverage.coverage?.last_successful_sync_at ?? null,
    loadedFrom,
    loadedTo,
    complete: incomingCoverage.complete,
    // Every retained incoming gap is reported, `expired_horizon` included: the list shows
    // WHAT was not loaded, while only the unresolved holes decide certification.
    gaps: incomingCoverage.gaps.map((gap) => ({ from: gap.gap_from, to: gap.gap_to, reason: gap.reason })),
    outgoingCoverageComplete: outgoingCoverage.complete,
    budgetPaused,
    pendingSync,
  };
}
