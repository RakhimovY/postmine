


import 'server-only';

import { createHash } from 'node:crypto';

import { logEvent, logWarn } from '@/lib/log';
import { createXGateway } from '@/lib/x-gateway';
import type { XGateway } from '@/lib/x-gateway';
import type { XScope } from '@/lib/x-gateway/ledger';
import type { XRepliesRawTweet } from '@/lib/x-gateway/types';
import type { ReplyContextManifest, ReplyContextMedia, ReplyContextNode, ReplyContextRoot, ReplyMessage } from './contract';
import { normalizeAuthors, normalizeXPost } from './normalize';
import * as store from './store';
import { messageFromPost } from './inbox';
import { PROVIDER_RATE_LIMIT_PAUSE_REASON, PROVIDER_SLICE_PAUSE_REASON } from './provider-sync';

const MAX_ANCESTORS = 50;

export interface ReplyContextDeps {
  admin: store.AdminClient;
  now: () => Date;
  postsLookup: XGateway['lookupPosts'];
}

export function defaultReplyContextDeps(admin: store.AdminClient): ReplyContextDeps {
  return {
    admin,
    now: () => new Date(),
    postsLookup: createXGateway({ admin }).lookupPosts,
  };
}

export type ReplyContextOutcome =
  | { ok: true; manifest: ReplyContextManifest }
  | { ok: false; error: 'unknown_target' | 'missing_target_post' };

function mediaFrom(row: store.PostRow): ReplyContextMedia[] {
  const media = (row.media ?? []) as Array<Record<string, unknown>>;
  return media.flatMap((item) => {
    const type = typeof item.type === 'string' ? item.type : null;
    if (!type) return [];
    return [{
      type,
      url: typeof item.url === 'string' ? item.url : null,
      previewImageUrl: typeof item.previewImageUrl === 'string' ? item.previewImageUrl : null,
      altText: typeof item.altText === 'string' ? item.altText : null,
    }];
  });
}

function nodeFrom(row: store.PostRow, connectedXUserId: string): ReplyContextNode {
  return {
    id: row.x_post_id,
    parentId: row.immediate_parent_id,
     
    // speaks as 'other' - never an invented id, never the connected account.
    authorId: row.author_id,
    speakerRole: row.author_id !== null && row.author_id === connectedXUserId ? 'self' : 'other',
    availableText: row.availability === 'available' ? row.note_text ?? row.text : null,
    fetchedAt: row.fetched_at,
  };
}

function rootFrom(row: store.PostRow): ReplyContextRoot {
  return {
    id: row.x_post_id,
    authorId: row.author_id,
    availableText: row.availability === 'available' ? row.note_text ?? row.text : null,
    mediaMetadata: mediaFrom(row),
    fetchedAt: row.fetched_at,
  };
}

/**
 * Build the manifest for ONE exact incoming target. The traversal follows immediate-parent
 * pointers with a visited set, a 50-ancestor cap, and root/account consistency checks; cycles
 * and inconsistent edges truncate explicitly instead of rendering a false path.
 */
export async function buildReplyContext(
  deps: ReplyContextDeps,
  account: { workspaceId: string; userId: string; xAccountId: string },
  targetId: string,
): Promise<ReplyContextOutcome> {
  const scope: store.RepliesScope = {
    workspaceId: account.workspaceId,
    userId: account.userId,
    xAccountId: account.xAccountId,
  };

  const targets = await store.selectInboxTargets(deps.admin, scope, ['mine', 'other', 'unresolved']);
  const target = targets.find((row) => row.x_post_id === targetId);
  if (!target) return { ok: false, error: 'unknown_target' };

  let targetPost = (await store.selectPostRows(deps.admin, scope, [targetId])).get(targetId);
  if (!targetPost) return { ok: false, error: 'missing_target_post' };

   
  // hydrated parent record, so ONE lookup round cannot resolve a deep unknown chain (the
  // single-round version made the user retry per ancestor). Each round is ONE budgeted
  // batch; a progress-less round (budget paused / provider failure) stops immediately.
  // Rounds are bounded by the SAME established limit as the traversal itself - a chain
  // cannot need more frontier rounds than the MAX_ANCESTORS cap - never by an arbitrary
  // smaller retry cap.
  let walk = await walkAncestors(deps, scope, targetPost);
  const attemptedIds = new Set<string>();
  const declaredUnavailable = new Set<string>();
  let rounds = 0;
  while (walk.missingIds.length > 0 && rounds <= MAX_ANCESTORS) {
    const frontier = walk.missingIds.filter((id) => !attemptedIds.has(id));
    if (frontier.length === 0) break;
    for (const id of frontier) attemptedIds.add(id);
    const hydrated = await hydrateMissing(deps, scope, account, frontier);
    for (const id of hydrated.unavailableIds) declaredUnavailable.add(id);
    if (hydrated.storedCount === 0) break;
    targetPost = (await store.selectPostRows(deps.admin, scope, [targetId])).get(targetId) ?? targetPost;
    walk = await walkAncestors(deps, scope, targetPost);
    rounds += 1;
  }

  return assembleContext(deps, scope, targetId, targetPost, walk, declaredUnavailable);
}

/** Shared manifest assembly. No hydration or alternate root inference. */
async function assembleContext(
  deps: Pick<ReplyContextDeps, 'admin' | 'now'>,
  scope: store.RepliesScope,
  targetId: string,
  targetPost: store.PostRow,
  walk: AncestorWalk,
  declaredUnavailable: ReadonlySet<string> = new Set(),
): Promise<ReplyContextOutcome & { ok: true }> {
  const missingIds = walk.missingIds.filter((id) => !declaredUnavailable.has(id));
  const unavailableIds = [...new Set([...walk.unavailableIds, ...declaredUnavailable])];
  const rootRow = walk.rootId ? (await store.selectPostRows(deps.admin, scope, [walk.rootId])).get(walk.rootId) : undefined;
  const missingTargetUnavailable = targetPost.availability !== 'available';
  // A standalone mention is its own root and always has a resolvable root (itself).
  const standalone = targetPost.immediate_parent_id === null;
  const complete = missingIds.length === 0
    && unavailableIds.length === 0
    && walk.truncatedReason === null
    && (standalone || rootRow !== undefined)
    && !missingTargetUnavailable;

  const expiredSegments: Array<{ from: string; to: string }> = [];
  if (!complete) {
    const gaps = await store.selectCoverageGaps(deps.admin, scope, 'incoming');
    const windowFrom = rootRow?.created_at_x ?? targetPost.created_at_x;
    for (const gap of gaps) {
      if (windowFrom && gap.gap_to >= windowFrom) expiredSegments.push({ from: gap.gap_from, to: gap.gap_to });
    }
  }

  // A standalone mention has no parent: the target IS the root and is serialized once.
  const root = standalone
    ? rootFrom(targetPost)
    : rootRow
      ? rootFrom(rootRow)
      : {
        id: walk.rootId ?? targetId,
        authorId: 'unknown',
        availableText: null,
        mediaMetadata: [],
        fetchedAt: null,
      };

  // walkAncestors builds target-parent -> root; the manifest is chronological root -> target
  // with the root itself excluded (serialized once in `root`).
  const ancestors = [...walk.chain]
    .reverse()
    .filter((row) => row.x_post_id !== root.id)
    .map((row) => nodeFrom(row, scope.xAccountId));
  const targetNode = nodeFrom(targetPost, scope.xAccountId);

  const manifest: ReplyContextManifest = {
    root,
    ancestors,
    target: targetNode,
    coverage: {
      complete,
      missingIds,
      unavailableIds,
      expiredSegments,
      truncatedReason: walk.truncatedReason,
    },
    revision: {
      manifestHash: createHash('sha256').update(JSON.stringify({
        root,
        ancestors,
        target: targetNode,
      })).digest('hex'),
      summaryRevision: null,
    },
  };
  logEvent('replies', 'context_built', { complete, ancestors: ancestors.length, missing: missingIds.length, unavailable: unavailableIds.length });
  return { ok: true, manifest };
}

interface AncestorWalk {
  rootId: string | null;
  chain: store.PostRow[];
  missingIds: string[];
  unavailableIds: string[];
  truncatedReason: string | null;
}

async function walkAncestors(
  deps: Pick<ReplyContextDeps, 'admin' | 'now'>,
  scope: store.RepliesScope,
  targetPost: store.PostRow,
): Promise<AncestorWalk> {
  return (await readStoredReplyGraphs(deps, scope, [targetPost])).get(targetPost.x_post_id)!;
}

/** One DB SELECT per frontier level, shared by paid callers and DB-only readers. */
export async function readStoredReplyGraphs(
  deps: Pick<ReplyContextDeps, 'admin' | 'now'>,
  scope: store.RepliesScope,
  targetPosts: readonly store.PostRow[],
): Promise<Map<string, AncestorWalk>> {
  const walks = targetPosts.map((target) => ({
    target, chain: [] as store.PostRow[], missingIds: [] as string[],
    unavailableIds: [] as string[], truncatedReason: null as string | null,
    visited: new Set([target.x_post_id]), cursor: target.immediate_parent_id,
  }));
  while (walks.some((walk) => walk.cursor !== null)) {
    const ids = new Set<string>();
    for (const walk of walks) {
      if (!walk.cursor) continue;
      if (walk.visited.has(walk.cursor) || walk.chain.length >= MAX_ANCESTORS) {
        walk.truncatedReason = walk.visited.has(walk.cursor) ? 'inconsistent_edge' : 'ancestor_cap';
        walk.cursor = null;
      } else ids.add(walk.cursor);
    }
    if (ids.size === 0) break;
    const rows = await store.selectPostRows(deps.admin, scope, [...ids]);
    for (const walk of walks) {
      if (!walk.cursor) continue;
      const id = walk.cursor;
      walk.visited.add(id);
      const row = rows.get(id);
      if (!row) {
        walk.missingIds.push(id);
        walk.cursor = null;
      } else if (walk.target.conversation_id !== null && row.conversation_id !== null
        && row.conversation_id !== walk.target.conversation_id) {
        walk.truncatedReason = 'inconsistent_edge';
        walk.cursor = null;
      } else {
        if (row.availability !== 'available') walk.unavailableIds.push(id);
        walk.chain.push(row);
        walk.cursor = row.immediate_parent_id;
      }
    }
  }
  return new Map(walks.map((walk) => {
    const last = walk.chain.at(-1);
    if (last?.immediate_parent_id === null && walk.target.conversation_id !== null
      && last.x_post_id !== walk.target.conversation_id) walk.truncatedReason = 'inconsistent_edge';
    const reachedRoot = last !== undefined && last.immediate_parent_id === null && walk.truncatedReason === null
      && walk.missingIds.length === 0;
    return [walk.target.x_post_id, {
      rootId: reachedRoot && last ? last.x_post_id : walk.target.conversation_id,
      chain: walk.chain, missingIds: walk.missingIds, unavailableIds: walk.unavailableIds,
      truncatedReason: walk.truncatedReason,
    }];
  }));
}

export type ReplyContextReadiness =
  | { state: 'ready' | 'waiting'; manifest: ReplyContextManifest; posts: readonly ReplyMessage[] }
  | { state: 'not_ready'; reason: 'context_not_hydrated' | 'unavailable' | 'inconsistent_edge' | 'ancestor_cap';
      manifest: ReplyContextManifest; posts: readonly ReplyMessage[] }
  | Extract<ReplyContextOutcome, { ok: false }>;

/** Ambient transport is selected once; incoming liveness only, never partial coverage. */
export async function readReplyIncomingWork(
  deps: Pick<ReplyContextDeps, 'admin' | 'now'>,
  scope: store.RepliesScope,
) {
  const [latestCheckpoint, resumable, gate, certification] = await Promise.all([
    store.selectLatestProviderWalkCheckpoint(deps.admin, scope, 'incoming'),
    store.selectResumableCheckpoints(deps.admin, scope),
    store.selectProviderRunGate(deps.admin, scope),
    store.readLaneCertification(deps.admin, scope, 'incoming'),
  ]);
  const selected = (row: store.CheckpointRow) => row.lane === 'incoming' && row.query_hash.startsWith('provider:');
  const pending = resumable.filter(selected).filter((row) => row.pending_token !== null);
  const checkpoint = pending[0] ?? (latestCheckpoint && selected(latestCheckpoint) ? latestCheckpoint : null);
  const liveLease = gate?.auto_run_claimed_until != null && Date.parse(gate.auto_run_claimed_until) > deps.now().getTime();
  const neutralProviderPause = gate?.last_run_status === 'paused'
    && (gate.last_run_error === PROVIDER_RATE_LIMIT_PAUSE_REASON || gate.last_run_error === PROVIDER_SLICE_PAUSE_REASON);
  const stopped = checkpoint?.status === 'failed' || checkpoint?.status === 'expired'
    || gate?.last_run_status === 'failed' || (gate?.last_run_status === 'paused' && !neutralProviderPause)
    || pending.some(store.isBudgetPause) || store.isBudgetPause(checkpoint);
  const owed = !stopped && pending.some((row) => row.status === 'active' || (row.status === 'paused'
    && (neutralProviderPause || row.pause_reason === PROVIDER_SLICE_PAUSE_REASON || row.pause_reason === PROVIDER_RATE_LIMIT_PAUSE_REASON)));
  return {
    state: stopped ? 'stopped' as const : liveLease ? 'running' as const : owed ? 'owed' as const : 'settled' as const,
    job: null, checkpoint, pending, gate, certification, nextAllowedAt: null,
  };
}

/** Home readiness never receives lookup, Redis or budget dependencies. */
export async function readReplyContextReadiness(
  deps: Pick<ReplyContextDeps, 'admin' | 'now'>,
  scope: store.RepliesScope,
  targetId: string,
): Promise<ReplyContextReadiness> {
  const target = (await store.selectInboxTargets(deps.admin, scope, ['mine', 'other', 'unresolved'], [targetId]))[0];
  if (!target) return { ok: false, error: 'unknown_target' };
  const post = (await store.selectPostRows(deps.admin, scope, [targetId])).get(targetId);
  if (!post) return { ok: false, error: 'missing_target_post' };
  const walk = await walkAncestors(deps, scope, post);
  const { manifest } = await assembleContext(deps, scope, targetId, post, walk);
  const ids = [...new Set([manifest.root.id, ...manifest.ancestors.map((node) => node.id), targetId])];
  const rows = await store.selectPostRows(deps.admin, scope, ids);
  const authors = await store.selectAuthorRows(deps.admin, scope,
    [...new Set([...rows.values()].flatMap((row) => row.author_id === null ? [] : [row.author_id]))]);
  const posts = ids.flatMap((id) => {
    const row = rows.get(id);
    if (!row) return [];
    const message = messageFromPost(row, id, authors, scope.xAccountId);
    return [{ ...message, isTarget: id === targetId, responseObservation: id === targetId ? target.response_observation : null,
      eligibility: id === targetId ? target.eligibility : null }];
  });
  if (manifest.coverage.unavailableIds.length > 0 || posts.some((message) => message.availability !== 'available')) {
    return { state: 'not_ready', reason: 'unavailable', manifest, posts };
  }
  if (walk.truncatedReason === 'inconsistent_edge' || walk.truncatedReason === 'ancestor_cap') {
    return { state: 'not_ready', reason: walk.truncatedReason, manifest, posts };
  }
  if (manifest.coverage.complete && posts.every((message) => message.text !== null)) {
    return { state: 'ready', manifest, posts };
  }
  const work = await readReplyIncomingWork(deps, scope);
  return work.state === 'running' || work.state === 'owed'
    ? { state: 'waiting', manifest, posts }
    : { state: 'not_ready', reason: 'context_not_hydrated', manifest, posts };
}

interface HydrationResult {
  storedCount: number;
  unavailableIds: string[];
}

/**
 * ONE budgeted lookup round for the currently known missing ids (spec 11.3: batch the
 * frontier, deduplicate, charge it). A failed lookup holds the reservation; a successful one
 * reconciles to the billed count and marks X-declared-unavailable ids.
 */
async function hydrateMissing(
  deps: ReplyContextDeps,
  scope: store.RepliesScope,
  account: { workspaceId: string; userId: string; xAccountId: string },
  missingIds: readonly string[],
): Promise<HydrationResult> {
  let storedCount = 0;
  let unavailableIds: string[] = [];
  const ids = [...new Set(missingIds)].slice(0, 100);
  if (ids.length === 0) return { storedCount, unavailableIds };

  try {
    const gatewayScope: XScope = { ...account, feature: 'replies_context', scopeId: crypto.randomUUID() };
    const page = await deps.postsLookup({ ids, scope: gatewayScope });
    if (page.failure) {
      logWarn('replies', 'context_hydration_failed', { error: page.failure.error.slice(0, 80) });
      return { storedCount, unavailableIds };
    }
    const mediaByKey = new Map(page.media.map((item) => [String(item.media_key), item]));
    const posts = [];
    for (const tweet of page.tweets) {
      const normalized = normalizeXPost(tweet as XRepliesRawTweet, mediaByKey);
      if (normalized.ok) posts.push(normalized.post);
    }
    storedCount += await store.upsertRepliesPosts(deps.admin, scope, posts);
    await store.upsertRepliesAuthors(deps.admin, scope, normalizeAuthors(page.users));
    await store.markPostsAvailability(deps.admin, scope, page.unavailableIds, 'unavailable');
    unavailableIds = page.unavailableIds;
  } catch (error) {
    logWarn('replies', 'context_hydration_failed', { error: error instanceof Error ? error.message.slice(0, 80) : 'unknown' });
  }
  return { storedCount, unavailableIds };
}
