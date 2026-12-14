


import 'server-only';
import { createHash, randomUUID } from 'node:crypto';

import { createAdminSupabase } from '@/lib/services/supabase';
import { readXConnectionView } from '@/lib/connections/x-connection-view';
import { cancelComposerPendingImage, cleanupPostImageTombstones, finalizeComposerPartImage, type ComposerPartAddress } from '@/lib/services/post-images';
import { deleteXPost, type XCredentials } from '@/lib/services/x';
import { isXSendDisabled } from '@/lib/services/x-publish-mode';
import { resolveComposerXLength } from '@/lib/composer/x-length';
import { authorizeXOperation } from '@/lib/platforms/x/capability-gate';
import { PublishError, type SocialAccountRow, type TargetPayload } from '@/lib/platforms/types';
import { weightedLength } from '@/lib/platforms/weighted';
import { planSlot } from '@/lib/posts/schedule-plan';
import { localDateOf, localWallTime, wallClockCandidates, zoneOffsetMinutes } from '@/lib/posts/schedule-time';
import {
  ScheduleError,
  bookedInstants,
  confirmSchedulePlan,
  createSchedulePreview,
  proposeAutoSlot,
  rethrowSql,
  runPlanAction,
  type ScheduleDeps,
  type ScheduleScope,
} from '@/lib/posts/schedule-service';
import { SCHEDULE_AUTO_GAP_MINUTES, type SlotPlanner } from '@/lib/posts/schedule-wire';
import { ConflictError, deletePost, unschedulePost } from '@/lib/posts/mutations';
import { publishComposerEntry, retryComposerEntry, type PublishStoredContentDeps } from '@/lib/posts/publish-stored-content';
import { abandonNativeReplyForPost } from '@/lib/composer/native-reply-recovery';
import { logError } from '@/lib/log';
import { getOwnPostsByIds } from '@/lib/x-analytics/store';
import type { OwnPost, XAnalyticsScope } from '@/lib/x-analytics/types';
import {
  COMPOSER_LIST_PAGE,
  DEFAULT_THREAD_OPTIONS,
  type ComposerEntry,
  type ComposerErrorCode,
  type ComposerListResponse,
  type ComposerPart,
  type ComposerTab,
  type ComposerThreadOptions,
  type CreateEntryRequest,
  type NextSlotResponse,
  type PublishPreviewResponse,
  type RescheduleRequest,
  type SchedulePreviewResponse,
  type ScheduleTarget,
  type UpdateEntryRequest,
} from './contract';
import {
  ENTRY_POST_COLUMNS,
  ENTRY_TARGET_COLUMNS,
  entryMetrics,
  nameUuid,
  slotLabel,
  toEntry,
  type EntryPhotoRow,
  type EntryPlanRow,
  type EntryPostRow,
  type EntryTargetRow,
} from './mapping';
import { normalizePart, partBlockers, postedTexts, validateParts } from './validation';

export type ComposerScope = ScheduleScope;

/** One named refusal: an English code, its HTTP status and any structured detail. */
export class ComposerDraftError extends Error {
  constructor(
    public readonly code: ComposerErrorCode,
    public readonly status: number,
    public readonly body: Record<string, unknown> = {},
  ) {
    super(`composer_draft_error: ${code}`);
    this.name = 'ComposerDraftError';
  }
}

/** Refuse before a profile lookup, a sent replay, failure settlement or reply abandonment. */
function requireComposerSend(): void {
  if (isXSendDisabled()) throw new ComposerDraftError('x_send_disabled', 409);
}

export type ComposerDeps = {
  schedule: Partial<ScheduleDeps>;
  publish: Partial<PublishStoredContentDeps>;
  charLimit: (workspaceId: string) => Promise<number>;
  /** The existing X capability gate: proves the stored account may post and returns fresh creds. */
  authorize: typeof authorizeXOperation;
  deleteXPost: typeof deleteXPost;
};

function resolveDeps(overrides: Partial<ComposerDeps> = {}): ComposerDeps {
  return {
    schedule: overrides.schedule ?? {},
    publish: overrides.publish ?? {},
    charLimit: overrides.charLimit ?? (async (workspaceId) => (await resolveComposerXLength(workspaceId)).charLimit),
    authorize: overrides.authorize ?? authorizeXOperation,
    deleteXPost: overrides.deleteXPost ?? deleteXPost,
  };
}

// ─── reads ────────────────────────────────────────────────────────────────────

/**
 * Sent entries carry the latest stored X counters of their post (x_post_metric_snapshots via getOwnPostsByIds): one read per page,
 * no X call. A post without a stored snapshot, or a failed read, has no metrics (null) - never a zero. Fake (simulated) ids are skipped.
 */
async function attachSentMetrics(xScope: XAnalyticsScope, entries: Map<string, ComposerEntry>, targetByPost: Map<string, EntryTargetRow>): Promise<void> {
  const remoteByEntry = new Map<string, string>();
  for (const entry of entries.values()) {
    if (entry.status !== 'sent' || entry.simulated) continue;
    const remote = targetByPost.get(entry.id)?.remote_post_id;
    if (remote && /^\d{1,20}$/.test(remote)) remoteByEntry.set(entry.id, remote);
  }
  const latestByRemote = new Map<string, OwnPost['latest']>();
  const remoteIds = [...new Set(remoteByEntry.values())];
  if (remoteIds.length > 0) {
    try {
      for (const post of await getOwnPostsByIds({ ...xScope, postIds: remoteIds })) latestByRemote.set(post.postId, post.latest);
    } catch (error) {
      logError('x-analytics', 'composer_sent_metrics_failed', error, { workspaceId: xScope.workspaceId, count: remoteIds.length });
      return;
    }
  }
  for (const entry of entries.values()) {
    if (entry.status !== 'sent') continue;
    const remote = remoteByEntry.get(entry.id);
    entry.metrics = remote ? entryMetrics(latestByRemote.get(remote) ?? null) : null;
  }
}

export async function loadEntries(scope: ComposerScope, ids: readonly string[], xScope: XAnalyticsScope | null = null): Promise<Map<string, ComposerEntry>> {
  const result = new Map<string, ComposerEntry>();
  if (ids.length === 0) return result;
  const admin = createAdminSupabase();
  const posts = await admin.from('posts').select(ENTRY_POST_COLUMNS)
    .eq('author_id', scope.userId).eq('workspace_id', scope.workspaceId).eq('project_id', scope.projectId)
    .in('id', [...ids]);
  if (posts.error) throw new Error(`composer entry read failed: ${posts.error.message}`);
  const rows = (posts.data ?? []) as unknown as EntryPostRow[];
  if (rows.length === 0) return result;
  const postIds = rows.map((row) => row.id);
  const [targets, photos, plans] = await Promise.all([
    admin.from('post_targets').select(ENTRY_TARGET_COLUMNS).in('post_id', postIds).order('created_at', { ascending: true }),
    admin.from('post_image_refs').select('post_id,part_id,asset_id,alt,ordinal').in('post_id', postIds),
    admin.from('post_schedule_plans').select('post_id,instant_utc,display_timezone,lifecycle,plan_revision,auto_constraints')
      .eq('user_id', scope.userId).in('post_id', postIds),
  ]);
  if (targets.error || photos.error || plans.error) throw new Error('composer entry projection read failed');
  const targetByPost = new Map<string, EntryTargetRow>();
  for (const target of (targets.data ?? []) as unknown as EntryTargetRow[]) {
    if (!targetByPost.has(target.post_id)) targetByPost.set(target.post_id, target);
  }
  const photoRows = (photos.data ?? []) as EntryPhotoRow[];
  const planByPost = new Map(((plans.data ?? []) as EntryPlanRow[]).map((plan) => [plan.post_id, plan]));
  for (const post of rows) {
    result.set(post.id, toEntry({
      post,
      target: targetByPost.get(post.id) ?? null,
      photos: photoRows.filter((photo) => photo.post_id === post.id),
      plan: planByPost.get(post.id) ?? null,
    }));
  }
  if (xScope) await attachSentMetrics(xScope, result, targetByPost);
  return result;
}

/** One owner-scoped entry; a foreign or missing id is the same 404. */
export async function getEntry(scope: ComposerScope, id: string): Promise<ComposerEntry> {
  const entry = (await loadEntries(scope, [id])).get(id);
  if (!entry) throw new ComposerDraftError('not_found', 404);
  return entry;
}

function decodeCursor(cursor: string | null): number {
  if (!cursor) return 0;
  const offset = Number(Buffer.from(cursor, 'base64url').toString('utf8'));
  if (!Number.isSafeInteger(offset) || offset < 0) throw new ComposerDraftError('invalid_body', 400);
  return offset;
}

/**
 * Drafts and Failed by last edit, Scheduled by slot (in-flight publications stay in the queue
 * until they settle), Sent by publication time. Legacy Posts are listed exactly like entries.
 * The tab of each Post is decided once, in `list_composer_entries`.
 */
export async function listEntries(
  scope: ComposerScope,
  tab: ComposerTab,
  cursor: string | null,
  xScope: XAnalyticsScope | null = null,
  limit: number = COMPOSER_LIST_PAGE,
): Promise<ComposerListResponse> {
  const offset = decodeCursor(cursor);
  const { data, error } = await createAdminSupabase().rpc('list_composer_entries', {
    p_user_id: scope.userId,
    p_workspace_id: scope.workspaceId,
    p_project_id: scope.projectId,
    p_tab: tab,
    p_offset: offset,
    // One extra row tells whether a next page exists.
    p_limit: limit + 1,
  });
  if (error) throw new Error(`composer list read failed: ${error.message}`);
  const page = data as { ids: string[]; counts: ComposerListResponse['counts'] };
  const visible = page.ids.slice(0, limit);
  const entries = await loadEntries(scope, visible, xScope);
  return {
    entries: visible.flatMap((id) => entries.get(id) ?? []),
    counts: page.counts,
    nextCursor: page.ids.length > limit ? Buffer.from(String(offset + limit)).toString('base64url') : null,
  };
}

// ─── create / edit ────────────────────────────────────────────────────────────

type EntryDocument = {
  parts: ComposerPart[];
  title: string;
  scratchpad: string;
  threadOptions: ComposerThreadOptions;
};

function assertValidParts(parts: readonly ComposerPart[]): ComposerPart[] {
  const violation = validateParts(parts);
  if (violation) throw new ComposerDraftError(violation.code, 400, { partId: violation.partId });
  return parts.map(normalizePart);
}

/** The RPC arguments: parts without photos, and photos as `[{partId, assetId, alt}]` in order. */
function documentArgs(document: EntryDocument) {
  return {
    p_parts: document.parts.map((part) => ({ id: part.id, text: part.text, gif: part.gif, poll: part.poll, disclosures: part.disclosures })),
    p_photos: document.parts.flatMap((part) => part.photos.map((photo) => ({ partId: part.id, assetId: photo.assetId, alt: photo.alt }))),
    p_title: document.title,
    p_scratchpad: document.scratchpad,
    p_thread_options: document.threadOptions,
  };
}

/** SQL refusal -> named composer error. Unknown messages stay real failures. */
function entryWriteError(message: string): ComposerDraftError | null {
  if (message.includes('composer_stale_revision')) return new ComposerDraftError('stale_revision', 409);
  if (message.includes('composer_not_editable')) return new ComposerDraftError('not_editable', 409);
  if (message.includes('composer_not_found')) return new ComposerDraftError('not_found', 404);
  if (/image_(not_found|referenced|cancelled|limit|alt)/.test(message)) return new ComposerDraftError('asset_not_ready', 409);
  if (message.includes('post_image_post_part_order') || message.includes('post_image_refs_ordinal_check')) {
    return new ComposerDraftError('too_many_photos', 400);
  }
  return null;
}

async function saveDraftDocument(
  scope: ComposerScope,
  postId: string | null,
  expectedRevision: number | null,
  document: EntryDocument,
): Promise<string> {
  const { data, error } = await createAdminSupabase().rpc('save_composer_entry', {
    p_user_id: scope.userId,
    p_workspace_id: scope.workspaceId,
    p_project_id: scope.projectId,
    p_post_id: postId,
    p_expected_revision: expectedRevision,
    ...documentArgs(document),
  });
  if (error) throw entryWriteError(error.message) ?? new Error(`composer entry save failed: ${error.message}`);
  return (data as { postId: string }).postId;
}

export async function createEntry(scope: ComposerScope, request: CreateEntryRequest): Promise<ComposerEntry> {
  return (await createEntryResult(scope, request)).entry;
}

/** Only the winning Studio create emits compose_post. A replay returns the original entry. */
export async function createEntryResult(scope: ComposerScope, request: CreateEntryRequest): Promise<{ entry: ComposerEntry; created: boolean }> {
  if (request.forPublish) requireComposerSend();
  const studio = request.studioPostId !== undefined;
  if (studio && request.homeDraftRefId !== undefined) throw new ComposerDraftError('invalid_body', 400);
  // Photo references use PostgreSQL UUID spelling, while part IDs live in JSON.
  const parts = studio ? request.parts.map((part) => ({
    ...part, id: part.id.toLowerCase(),
    photos: part.photos.map((photo) => ({ ...photo, assetId: photo.assetId.toLowerCase() })),
  })) : request.parts;
  const document: EntryDocument = {
    parts: assertValidParts(parts),
    title: request.title ?? '',
    scratchpad: request.scratchpad ?? '',
    threadOptions: request.threadOptions ?? DEFAULT_THREAD_OPTIONS,
  };
  if (studio) {
    const { data, error } = await createAdminSupabase().rpc('studio_save_composer_entry', {
      p_user_id: scope.userId,
      p_workspace_id: scope.workspaceId,
      p_project_id: scope.projectId,
      p_studio_post_id: request.studioPostId,
      ...documentArgs(document),
    });
    if (error) throw entryWriteError(error.message) ?? new Error(`studio draft save failed: ${error.message}`);
    // Project the locked RPC snapshot. A separate getEntry could adopt a newer revision.
    const { outcome, post, photos } = data as {
      outcome: 'created' | 'replayed' | 'conflict';
      post: EntryPostRow;
      photos: { partId: string; assetId: string; alt: string }[];
    };
    const entry = toEntry({
      post, target: null, plan: null,
      photos: photos.map(({ partId, assetId, alt }, ordinal) => ({
        post_id: post.id, part_id: partId, asset_id: assetId, alt, ordinal,
      })),
    });
    if (outcome === 'conflict') throw new ComposerDraftError('stale_revision', 409, { entry });
    return { entry, created: outcome === 'created' };
  }
  let postId: string;
  if (request.homeDraftRefId) {
    // Existing verified Composer scope plus canonical connected X identity, never a client claim.
    const connection = await readXConnectionView(scope.userId, scope.workspaceId);
    const { data, error } = await createAdminSupabase().rpc('home_save_composer_entry', {
      p_user_id: scope.userId,
      p_workspace_id: scope.workspaceId,
      p_project_id: scope.projectId,
      ...documentArgs(document),
      p_x_account_id: connection?.externalUserId ?? null,
      p_home_ref: request.homeDraftRefId,
    });
    if (error) throw entryWriteError(error.message) ?? new Error(`composer entry save failed: ${error.message}`);
    postId = (data as { postId: string }).postId;
  } else {
    postId = await saveDraftDocument(scope, null, null, document);
  }
  return { entry: await getEntry(scope, postId), created: true };
}

async function staleRevision(scope: ComposerScope, id: string): Promise<never> {
  throw new ComposerDraftError('stale_revision', 409, { entry: await getEntry(scope, id) });
}

/**
 * PATCH. A draft saves under the draft-revision CAS. A scheduled entry keeps its slot: the
 * edited document becomes the plan's working revision and the existing `applyWorking`
 * re-freezes the plan, so what publishes is always what was last applied.
 */
export async function updateEntry(
  scope: ComposerScope,
  id: string,
  request: UpdateEntryRequest,
  depOverrides: Partial<ComposerDeps> = {},
): Promise<ComposerEntry> {
  const deps = resolveDeps(depOverrides);
  let current = await getEntry(scope, id);
  if (current.status === 'failed') {
    // A failure that posted nothing is a draft again; a partial or unknown one is not editable.
    if (!await settleFailure(scope, id)) throw new ComposerDraftError('not_editable', 409, { reason: 'partial_publish' });
    current = await getEntry(scope, id);
  }
  if (current.status !== 'draft' && current.status !== 'scheduled') throw new ComposerDraftError('not_editable', 409);
  if (current.revision !== request.expectedRevision) return staleRevision(scope, id);
  const document: EntryDocument = {
    parts: request.parts ? assertValidParts(request.parts) : current.parts,
    title: request.title ?? current.title,
    scratchpad: request.scratchpad ?? current.scratchpad,
    threadOptions: request.threadOptions ?? current.threadOptions,
  };

  if (current.status === 'draft') {
    try {
      await saveDraftDocument(scope, id, request.expectedRevision, document);
    } catch (error) {
      if (error instanceof ComposerDraftError && error.code === 'stale_revision') return staleRevision(scope, id);
      throw error;
    }
    return getEntry(scope, id);
  }

  // A scheduled entry must stay publishable: the re-freeze is a send consent for the slot.
  const blockers = partBlockers(document.parts, document.threadOptions, await deps.charLimit(scope.workspaceId));
  if (blockers.length > 0) throw new ComposerDraftError('blocked', 400, { blockers });
  const { data, error } = await createAdminSupabase().rpc('save_composer_schedule_working', {
    p_user_id: scope.userId,
    p_workspace_id: scope.workspaceId,
    p_project_id: scope.projectId,
    p_post_id: id,
    p_expected_revision: request.expectedRevision,
    p_action_id: randomUUID(),
    ...documentArgs(document),
  });
  if (error) {
    if (error.message.includes('composer_stale_revision')) return staleRevision(scope, id);
    if (/schedule_(claimed|outcome_unknown)/.test(error.message)) throw new ComposerDraftError('not_editable', 409);
    throw entryWriteError(error.message) ?? new Error(`composer schedule working save failed: ${error.message}`);
  }
  const working = data as { planId: string; planRevision: number };
  try {
    await runPlanAction(scope, {
      action: 'applyWorking',
      projectId: scope.projectId,
      planId: working.planId,
      expectedPlanRevision: working.planRevision,
      expectedPostRevision: request.expectedRevision,
      actionId: randomUUID(),
    }, deps.schedule);
  } catch (error) {
    throw scheduleFailure(error);
  }
  return getEntry(scope, id);
}



export async function finalizeComposerPhoto(
  scope: ComposerScope,
  address: ComposerPartAddress,
  uploadId: string,
  depOverrides: Partial<ComposerDeps> = {},
): Promise<void> {
  const deps = resolveDeps(depOverrides);
  const { apply } = await finalizeComposerPartImage(scope, address, uploadId);
  if (!apply) return;
  try {
    await runPlanAction(scope, {
      action: 'applyWorking',
      projectId: scope.projectId,
      planId: apply.planId,
      expectedPlanRevision: apply.planRevision,
      expectedPostRevision: apply.expectedRevision,
      actionId: randomUUID(),
    }, deps.schedule);
  } catch {
    // The typed failure (`image_not_applied`) replaces the schedule error; resolves only when the
    // re-freeze attached the photo after all.
    await cancelComposerPendingImage(scope, address, uploadId, apply.workingRevision);
  }
  await finalizeComposerPartImage(scope, address, uploadId);
}

// ─── delete ───────────────────────────────────────────────────────────────────

type LivePlan = { id: string; plan_revision: number };

export async function livePlan(scope: ComposerScope, postId: string): Promise<LivePlan | null> {
  const { data, error } = await createAdminSupabase().from('post_schedule_plans').select('id,plan_revision,lifecycle')
    .eq('post_id', postId).eq('user_id', scope.userId).eq('workspace_id', scope.workspaceId)
    .eq('project_id', scope.projectId).maybeSingle();
  if (error) throw new Error(`composer plan read failed: ${error.message}`);
  return data && data.lifecycle !== 'canceled' ? { id: data.id as string, plan_revision: data.plan_revision as number } : null;
}

/** The plan `cancel` action when a plan exists; a legacy bare schedule uses `unschedulePost`. */
async function cancelSchedule(scope: ComposerScope, postId: string, deps: ComposerDeps): Promise<void> {
  const plan = await livePlan(scope, postId);
  try {
    if (plan) {
      await runPlanAction(scope, {
        action: 'cancel',
        projectId: scope.projectId,
        planId: plan.id,
        expectedPlanRevision: plan.plan_revision,
        actionId: randomUUID(),
      }, deps.schedule);
    } else {
      await unschedulePost(scope.userId, postId);
    }
  } catch (error) {
    if (error instanceof ConflictError) throw new ComposerDraftError('not_editable', 409);
    throw scheduleFailure(error);
  }
}

/**
 * The X ids of EVERY published step in publish order, or null when the record cannot prove it:
 * a step that is not an object, an unknown kind, a non-integer or out-of-range index, a missing,
 * empty or repeated id, a repeated part index, a gap in the part indices, (sent) fewer part steps
 * than frozen parts, or (failed-partial) no step or an unresolved dispatch marker. A partial or
 * ambiguous set would delete the local entry while posts stay on X, so it is refused before any
 * X call.
 */
function verifiedRemoteIds(
  target: { remote_post_id: string | null; segment_state: unknown; payload: unknown; dispatch_state: unknown } | null,
  outcome: 'sent' | 'failed',
): string[] | null {
  if (!target) return null;
  const payload = (target.payload && typeof target.payload === 'object' ? target.payload : {}) as TargetPayload;
  const segments = Array.isArray(payload.segments) ? payload.segments.length : 0;
  const chain = Array.isArray(payload.xParts) || segments > 0;
  const parts = Array.isArray(payload.xParts) ? payload.xParts.length : chain ? segments : 1;
  const partKind = chain ? 'segment' : 'main';
  if (target.segment_state !== null && target.segment_state !== undefined && !Array.isArray(target.segment_state)) return null;
  const steps: unknown[] = Array.isArray(target.segment_state) ? target.segment_state : [];

  const partIds = new Map<number, string>();
  const seen = new Set<string>();
  let comment: string | null = null;
  for (const step of steps) {
    if (!step || typeof step !== 'object' || !('kind' in step) || !('index' in step) || !('remotePostId' in step)) return null;
    const { kind, index, remotePostId } = step;
    if (typeof remotePostId !== 'string' || remotePostId === '' || seen.has(remotePostId)) return null;
    if (typeof index !== 'number' || !Number.isInteger(index) || index < 0) return null;
    seen.add(remotePostId);
    if (kind === partKind) {
      if (index >= parts || partIds.has(index)) return null;
      partIds.set(index, remotePostId);
    } else if (kind === 'first_comment') {
      if (index !== 0 || comment !== null) return null;
      comment = remotePostId;
    } else {
      return null;
    }
  }
  const recorded = partIds.size;
  for (let index = 0; index < recorded; index += 1) if (!partIds.has(index)) return null;

  if (outcome === 'sent') {
    if (steps.length === 0) return parts === 1 && target.remote_post_id ? [target.remote_post_id] : null;
    if (recorded !== parts) return null;
  } else if (target.dispatch_state !== null || recorded === 0) {
    // Only the recorded steps are on X, and only if no attempt is still unresolved.
    return null;
  }
  return [...Array.from({ length: recorded }, (_, index) => partIds.get(index) as string), ...(comment ? [comment] : [])];
}

/** `settle_composer_entry_failure`: true when a failed attempt that posted nothing became a draft. */
async function settleFailure(scope: ComposerScope, id: string): Promise<boolean> {
  const { data, error } = await createAdminSupabase().rpc('settle_composer_entry_failure', {
    p_user_id: scope.userId, p_workspace_id: scope.workspaceId, p_project_id: scope.projectId, p_post_id: id,
  });
  if (error) throw new Error(`composer failure settle failed: ${error.message}`);
  return data === true;
}

/**
 * A SENT entry is removed from X first: the owned stored account is authorized with the
 * existing capability gate (a refusal is a reconnect error and reaches X zero times), then
 * every published step is deleted last first. Any X failure keeps the entry, so the user can
 * retry; X answering 404 for an already-deleted post counts as deleted.
 */
async function deleteSentOnX(scope: ComposerScope, id: string, deps: ComposerDeps, outcome: 'sent' | 'failed'): Promise<void> {
  const admin = createAdminSupabase();
  const { data: target, error } = await admin.from('post_targets').select('account_id,remote_post_id,segment_state,payload,dispatch_state')
    .eq('post_id', id).order('created_at', { ascending: true }).limit(1).maybeSingle();
  if (error) throw new Error(`composer sent target read failed: ${error.message}`);
  const remoteIds = verifiedRemoteIds(target, outcome);
  if (!remoteIds) throw new ComposerDraftError('x_delete_failed', 502, { detail: 'remote_ids_unverified' });
  const { data: account, error: accountError } = await admin.from('social_accounts').select('*')
    .eq('id', target?.account_id ?? '').eq('workspace_id', scope.workspaceId).maybeSingle();
  if (accountError) throw new Error(`composer sent account read failed: ${accountError.message}`);
  if (!account) throw new ComposerDraftError('x_reconnect_required', 403);
  let creds: XCredentials;
  try {
    creds = await deps.authorize({ account: account as SocialAccountRow, operations: ['post'] });
  } catch (failure) {
    if (failure instanceof PublishError && failure.kind === 'auth') {
      throw new ComposerDraftError('x_reconnect_required', 403, { detail: failure.message });
    }
    if (failure instanceof PublishError) throw new ComposerDraftError('x_delete_failed', 502, { detail: failure.code });
    throw failure;
  }
  for (const remoteId of [...remoteIds].reverse()) {
    try {
      await deps.deleteXPost(creds, remoteId, {
        feature: 'composer_delete', workspaceId: scope.workspaceId, userId: scope.userId,
        xAccountId: typeof account.meta?.xUserId === 'string' ? account.meta.xUserId : undefined,
        scopeId: id,
      });
    } catch (failure) {
      if (failure instanceof PublishError) throw new ComposerDraftError('x_delete_failed', 502, { detail: failure.code });
      throw failure;
    }
  }
  const { error: deleteError } = await admin.from('posts').delete().eq('id', id).eq('author_id', scope.userId)
    .eq('workspace_id', scope.workspaceId).eq('project_id', scope.projectId);
  if (deleteError) throw new Error(`composer sent entry delete failed: ${deleteError.message}`);
  await cleanupPostImageTombstones(scope.userId, scope.workspaceId);
}

/** Native denials that refuse BEFORE any reservation or wire (`billing_native_admit`). */
const PRE_DISPATCH_FAILURES: readonly string[] = ['native_quota_exhausted'];

/**
 * Positive persisted proof that a failed entry never reached X, read from server rows only:
 * the underlying Post is BLOCKED (the native quota denial's own state), its single target is a
 * failed pre-dispatch denial with no remote id, no publish time, an empty step record and no
 * dispatch marker, and EVERY native generation of that target is accounted for: the newest is
 * the quota_blocked denial (no admission, no parts) and every older one is closed with either
 * no admission and no parts (an earlier denial) or only no_send parts, each matched by its
 * immutable no-send evidence. Any receipt, any reserved/started/confirmed part, an admitted
 * generation, an unknown field or a short read is not proof. `settle_composer_entry_failure`
 * returning false only means "not recoverable to Draft"; it never proves either outcome.
 */
async function provenNeverPosted(scope: ComposerScope, id: string): Promise<boolean> {
  const admin = createAdminSupabase();
  const post = await admin.from('posts').select('status').eq('id', id).eq('author_id', scope.userId)
    .eq('workspace_id', scope.workspaceId).eq('project_id', scope.projectId).maybeSingle();
  if (post.error) throw new Error(`composer delete proof post read failed: ${post.error.message}`);
  if (post.data?.status !== 'blocked') return false;
  const targets = await admin.from('post_targets')
    .select('id,status,error_code,remote_post_id,published_at,segment_state,dispatch_state', { count: 'exact' }).eq('post_id', id);
  if (targets.error) throw new Error(`composer delete proof target read failed: ${targets.error.message}`);
  const target = targets.data?.length === 1 && targets.count === 1 ? targets.data[0] : null;
  if (!target || target.status !== 'failed' || !PRE_DISPATCH_FAILURES.includes(target.error_code ?? '')
    || target.remote_post_id !== null || target.published_at !== null || target.dispatch_state !== null
    || !(target.segment_state === null || (Array.isArray(target.segment_state) && target.segment_state.length === 0))) return false;

  const dispatches = await admin.from('billing_native_dispatches').select('id,account_id,generation,state,admission', { count: 'exact' })
    .eq('target_id', target.id).order('generation', { ascending: true });
  if (dispatches.error) throw new Error(`composer delete proof dispatch read failed: ${dispatches.error.message}`);
  const generations = dispatches.data ?? [];
  if (generations.length === 0 || dispatches.count !== generations.length) return false;
  const ids = generations.map((generation) => generation.id as string);
  const [parts, noSends, receiptsByTarget, receiptsByDispatch] = await Promise.all([
    admin.from('billing_native_parts').select('dispatch_id,step_id,account_id,state', { count: 'exact' }).in('dispatch_id', ids),
    admin.from('billing_native_no_send').select('dispatch_id,step_id,target_id,account_id,reason', { count: 'exact' }).in('dispatch_id', ids),
    admin.from('billing_native_receipts').select('id', { count: 'exact', head: true }).eq('target_id', target.id),
    admin.from('billing_native_receipts').select('id', { count: 'exact', head: true }).in('dispatch_id', ids),
  ]);
  if (parts.error || noSends.error || receiptsByTarget.error || receiptsByDispatch.error) {
    throw new Error('composer delete proof native history read failed');
  }
  const partRows = parts.data ?? [];
  const noSendRows = noSends.data ?? [];
  if (parts.count !== partRows.length || noSends.count !== noSendRows.length) return false;
  if (receiptsByTarget.count !== 0 || receiptsByDispatch.count !== 0) return false;

  return generations.every((generation, index) => {
    if (generation.account_id !== scope.userId) return false;
    const own = partRows.filter((part) => part.dispatch_id === generation.id);
    if (index === generations.length - 1) {
      return generation.state === 'quota_blocked' && generation.admission === null && own.length === 0;
    }
    if (generation.state !== 'closed') return false;
    if (own.length === 0) return generation.admission === null;
    return own.every((part) => part.state === 'no_send' && part.account_id === scope.userId && noSendRows.some((evidence) =>
      evidence.dispatch_id === generation.id && evidence.step_id === part.step_id && evidence.target_id === target.id
      && evidence.account_id === scope.userId && (evidence.reason === 'never_started' || evidence.reason === 'provider_rejected')));
  });
}

/**
 * Draft: removed. Scheduled: the plan is cancelled first, then the Post is removed. Sent: the
 * X posts are deleted first, then the Post (see `deleteSentOnX`). Failed: a failure that posted
 * nothing returns to Draft and is removed; a failure with positive proof that it never reached
 * X (`provenNeverPosted`) is removed locally with zero X calls; any other failed entry removes
 * its recorded X parts first. In-flight entries are refused.
 *
 * The never-posted removal goes through the canonical atomic `delete_post` RPC, which deletes
 * only a draft/scheduled/blocked Post that is not partially published under the Post row lock.
 * Every native path that could reach X after the proof read leaves the Post off that set first:
 * Retry claims and schedule retries set it to publishing under the same lock before admission,
 * admission requires a publishing Post, an unknown outcome stays publishing or resolves to done,
 * and any recorded step makes it partially published. A later quota denial returns it to
 * blocked without a wire. So a refusal there is a Conflict (409) that keeps the entry; it never
 * falls through to the X path or to success.
 */
export async function deleteEntry(
  scope: ComposerScope,
  id: string,
  depOverrides: Partial<ComposerDeps> = {},
): Promise<void> {
  const deps = resolveDeps(depOverrides);
  const entry = await getEntry(scope, id);
  if (entry.status === 'sent') return deleteSentOnX(scope, id, deps, 'sent');
  if (entry.status === 'failed' && !await settleFailure(scope, id) && !await provenNeverPosted(scope, id)) {
    return deleteSentOnX(scope, id, deps, 'failed');
  }
  if (entry.status === 'scheduled') await cancelSchedule(scope, id, deps);
  else if (entry.status !== 'draft' && entry.status !== 'failed') throw new ComposerDraftError('not_editable', 409);
  try {
    await deletePost(scope.userId, id);
  } catch (error) {
    if (error instanceof ConflictError) throw new ComposerDraftError('not_editable', 409);
    throw error;
  }
}

// ─── scheduling ───────────────────────────────────────────────────────────────

/** ScheduleError -> named composer error. Anything else is a real failure. */
function scheduleFailure(error: unknown): unknown {
  if (!(error instanceof ScheduleError)) return error;
  switch (error.code) {
    case 'DST_CHOICE_REQUIRED':
      return new ComposerDraftError('dst_ambiguous', 409, { candidates: error.details?.candidates ?? [] });
    case 'INVALID_TIME':
      return new ComposerDraftError('invalid_time', 400);
    case 'NO_FIT':
      return new ComposerDraftError('no_free_slot', 409, error.details ? { details: error.details } : {});
    case 'SLOT_CONFLICT':
      return new ComposerDraftError('slot_conflict', 409);
    case 'STALE_PREVIEW':
      return new ComposerDraftError('stale_preview', 409);
    case 'ACCOUNT_NOT_READY':
      return new ComposerDraftError('account_not_ready', 409, error.details?.reason ? { reason: error.details.reason } : {});
    case 'ASSET_NOT_READY':
      return new ComposerDraftError('asset_not_ready', 409);
    case 'NOT_FOUND':
      return new ComposerDraftError('not_found', 404);
    case 'REPLY_NOT_SCHEDULABLE':
      return new ComposerDraftError('not_schedulable', 409);
    default:
      return new ComposerDraftError('not_editable', 409);
  }
}

export async function connectedAccountId(scope: ComposerScope): Promise<string> {
  const { data, error } = await createAdminSupabase().from('social_accounts').select('id,status')
    .eq('workspace_id', scope.workspaceId).eq('platform', 'x').is('disconnected_at', null)
    .order('created_at', { ascending: true }).limit(1).maybeSingle();
  if (error) throw new Error(`composer account read failed: ${error.message}`);
  if (!data) throw new ComposerDraftError('not_connected', 409);
  if (data.status === 'expired') throw new ComposerDraftError('token_expired', 409);
  return data.id as string;
}

const SLOT_BUCKET_MS = 5 * 60_000;
const GAP_MS = SCHEDULE_AUTO_GAP_MINUTES * 60_000;

/** The first whole minute at or after `from` that keeps the auto gap to every booked instant. */
function followingFreeMinute(from: number, booked: readonly number[]): number {
  let candidate = Math.ceil(from / 60_000) * 60_000;
  for (;;) {
    const conflict = booked.find((instant) => Math.abs(instant - candidate) < GAP_MS);
    if (conflict === undefined) return candidate;
    candidate = Math.ceil((conflict + GAP_MS) / 60_000) * 60_000;
  }
}

/** The wall clock of an existing instant, with its own offset so a DST overlap stays exact. */
function wallClockOf(instant: number, timeZone: string): Extract<ScheduleTarget, { mode: 'at' }> {
  const offset = zoneOffsetMinutes(instant, timeZone);
  return {
    mode: 'at',
    localDate: localDateOf(instant, timeZone) ?? '',
    localTime: localWallTime(instant, timeZone),
    timeZone,
    ...(offset !== null ? { selectedOffsetMinutes: offset } : {}),
  };
}

/**
 * The composer's queue planner: the accepted `planSlot` with a stable per-owner seed and the
 * clock rounded up to a 5-minute bucket, so "next free slot" and the preview that books it
 * agree for the same occupancy. `notBefore`/`extraBooked` let a bulk reschedule assign
 * consecutive slots in list order, each respecting the 30-minute gap of the ones before it.
 */
export function composerSlotPlanner(input: { notBefore?: string; extraBooked?: readonly string[] } = {}): SlotPlanner {
  return (request) => {
    const now = Math.ceil(Date.parse(request.nowUtc) / SLOT_BUCKET_MS) * SLOT_BUCKET_MS;
    const floor = input.notBefore ? Date.parse(input.notBefore) : now;
    return planSlot({
      ...request,
      nowUtc: new Date(Math.max(now, floor)).toISOString(),
      authorizedBookedInstants: [...request.authorizedBookedInstants, ...(input.extraBooked ?? [])],
    });
  };
}

export function composerScheduleDeps(
  scope: ComposerScope, deps: ComposerDeps, planner: SlotPlanner,
  queueBooking: NonNullable<ScheduleDeps['queueBooking']> = {},
): Partial<ScheduleDeps> {
  const seed = Number.parseInt(createHash('sha1').update(`composer-slot:${scope.userId}`).digest('hex').slice(0, 8), 16);
  return { ...deps.schedule, planSlot: planner, randomSeed: () => seed, queueBooking };
}

export async function nextSlot(
  scope: ComposerScope,
  timeZone: string,
  depOverrides: Partial<ComposerDeps> = {},
): Promise<NextSlotResponse> {
  const deps = resolveDeps(depOverrides);
  const accountId = await connectedAccountId(scope);
  try {
    const proposal = await proposeAutoSlot(scope, { accountId, displayTimezone: timeZone, excludePostIds: [], queueBooking: {} },
      composerScheduleDeps(scope, deps, composerSlotPlanner()));
    return { at: proposal.instantUtc, label: slotLabel(proposal.instantUtc, timeZone) };
  } catch (error) {
    throw scheduleFailure(error);
  }
}



export async function freeSlots(scope: ComposerScope, timeZone: string, count: number): Promise<NextSlotResponse[]> {
  const accountId = await connectedAccountId(scope);
  const found: string[] = [];
  while (found.length < count) {
    try {
      const next = await proposeNextSlot(scope, { accountId, timeZone, excludePostIds: [], extraBooked: found });
      if (found.includes(next)) break;
      found.push(next);
    } catch (error) {
      if (error instanceof ComposerDraftError && error.code === 'no_free_slot') break;
      throw error;
    }
  }
  return found.map((at) => ({ at, label: slotLabel(at, timeZone) }));
}



export async function proposeNextSlot(
  scope: ComposerScope,
  input: { accountId: string; timeZone: string; excludePostIds: readonly string[]; notBefore?: string; extraBooked?: readonly string[] },
): Promise<string> {
  const queueBooking = { notBefore: input.notBefore, extraBooked: input.extraBooked };
  const planner = composerSlotPlanner(queueBooking);
  try {
    const proposal = await proposeAutoSlot(scope, {
      accountId: input.accountId, displayTimezone: input.timeZone, excludePostIds: input.excludePostIds, queueBooking,
    }, composerScheduleDeps(scope, resolveDeps(), planner, queueBooking));
    return proposal.instantUtc;
  } catch (error) {
    throw scheduleFailure(error);
  }
}

/** A draft legacy Post is adopted into the composer form before it can freeze parts. */
async function schedulableEntry(scope: ComposerScope, id: string): Promise<ComposerEntry> {
  const entry = await getEntry(scope, id);
  if (entry.status !== 'draft' && entry.status !== 'scheduled') throw new ComposerDraftError('not_schedulable', 409);
  if (entry.status === 'draft') {
    const { data, error } = await createAdminSupabase().from('posts').select('composer_parts').eq('id', id).single();
    if (error) throw new Error(`composer adoption read failed: ${error.message}`);
    if (data.composer_parts === null) {
      await saveDraftDocument(scope, id, entry.revision, entry);
      return getEntry(scope, id);
    }
  }
  return entry;
}

/**
 * `at` forwards the wall clock unchanged to the manual preview. A spring-forward gap has no
 * candidate at all, so it is named `dst_gap` (with the empty candidate list) instead of a
 * generic invalid time.
 */
function assertWallClockExists(target: Extract<ScheduleTarget, { mode: 'at' }>): void {
  const candidates = wallClockCandidates({ localDate: target.localDate, localTime: target.localTime, timeZone: target.timeZone });
  const [hour, minute] = target.localTime.split(':').map(Number);
  const parsed = new Date(`${target.localDate}T00:00:00Z`);
  const wellFormed = hour < 24 && minute < 60 && !Number.isNaN(parsed.getTime())
    && parsed.toISOString().slice(0, 10) === target.localDate;
  let zoneKnown = true;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: target.timeZone });
  } catch {
    zoneKnown = false;
  }
  if (candidates.length === 0 && wellFormed && zoneKnown) throw new ComposerDraftError('dst_gap', 409, { candidates: [] });
}

async function previewFor(
  scope: ComposerScope,
  entry: ComposerEntry,
  accountId: string,
  target: ScheduleTarget,
  planner: SlotPlanner,
  deps: ComposerDeps,
  queueBooking: NonNullable<ScheduleDeps['queueBooking']> = {},
): Promise<{ previewId: string; at: string; timeZone: string }> {
  const plan = entry.status === 'scheduled' ? await livePlan(scope, entry.id) : null;
  const base = {
    projectId: scope.projectId,
    postId: entry.id,
    expectedRevision: entry.revision,
    accountId,
    ...(plan ? { expectedPlanRevision: plan.plan_revision } : {}),
  };
  try {
    if (target.mode === 'at') {
      assertWallClockExists(target);
      const { preview } = await createSchedulePreview(scope, {
        mode: 'manual',
        ...base,
        localDate: target.localDate,
        localTime: target.localTime,
        timeZone: target.timeZone,
        ...(target.selectedOffsetMinutes !== undefined ? { selectedOffsetMinutes: target.selectedOffsetMinutes } : {}),
      }, deps.schedule);
      return { previewId: preview.previewId, at: preview.instantUtc, timeZone: target.timeZone };
    }
    const { preview } = await createSchedulePreview(scope, {
      mode: 'auto',
      ...base,
      displayTimezone: target.displayTimezone,
      actionId: randomUUID(),
    }, composerScheduleDeps(scope, deps, planner, queueBooking));
    return { previewId: preview.previewId, at: preview.instantUtc, timeZone: target.displayTimezone };
  } catch (error) {
    throw scheduleFailure(error);
  }
}

export async function schedulePreview(
  scope: ComposerScope,
  id: string,
  target: ScheduleTarget,
  depOverrides: Partial<ComposerDeps> = {},
): Promise<SchedulePreviewResponse> {
  const deps = resolveDeps(depOverrides);
  const entry = await schedulableEntry(scope, id);
  const accountId = await connectedAccountId(scope);
  const blockers = partBlockers(entry.parts, entry.threadOptions, await deps.charLimit(scope.workspaceId));
  const preview = await previewFor(scope, entry, accountId, target, composerSlotPlanner(), deps);
  return { previewId: preview.previewId, at: preview.at, label: slotLabel(preview.at, preview.timeZone), blockers };
}

type StoredPreview = { post_id: string; digest: string; expected_revision: number; expected_plan_revision: number | null };

async function storedPreview(scope: ComposerScope, previewId: string): Promise<StoredPreview | null> {
  const { data, error } = await createAdminSupabase().from('post_schedule_previews')
    .select('post_id,digest,expected_revision,expected_plan_revision')
    .eq('id', previewId).eq('user_id', scope.userId).eq('workspace_id', scope.workspaceId)
    .eq('project_id', scope.projectId).maybeSingle();
  if (error) throw new Error(`composer preview read failed: ${error.message}`);
  return data as StoredPreview | null;
}

/** Confirm refuses while the CURRENT parts carry a blocker, then books through the one confirm. */
export async function confirmSchedule(
  scope: ComposerScope,
  id: string,
  previewId: string,
  depOverrides: Partial<ComposerDeps> = {},
): Promise<ComposerEntry> {
  const deps = resolveDeps(depOverrides);
  const entry = await getEntry(scope, id);
  requireComposerSend();
  const preview = await storedPreview(scope, previewId);
  if (!preview || preview.post_id !== id) throw new ComposerDraftError('stale_preview', 409);
  const blockers = partBlockers(entry.parts, entry.threadOptions, await deps.charLimit(scope.workspaceId));
  if (blockers.length > 0) throw new ComposerDraftError('blocked', 400, { blockers });
  try {
    await confirmSchedulePlan(scope, {
      projectId: scope.projectId,
      previewId,
      previewDigest: preview.digest,
      actionId: nameUuid(`composer-confirm:${previewId}`),
      ...(preview.expected_plan_revision !== null ? { expectedPlanRevision: preview.expected_plan_revision } : {}),
    }, deps.schedule);
  } catch (error) {
    throw scheduleFailure(error);
  }
  return getEntry(scope, id);
}

export async function unschedule(
  scope: ComposerScope,
  id: string,
  depOverrides: Partial<ComposerDeps> = {},
): Promise<ComposerEntry> {
  const entry = await getEntry(scope, id);
  if (entry.status !== 'scheduled') throw new ComposerDraftError('not_editable', 409);
  await cancelSchedule(scope, id, resolveDeps(depOverrides));
  return getEntry(scope, id);
}

/**
 * Bulk reschedule, all or nothing. `next` gives the entries consecutive free slots in the
 * given order; `at` puts the first at that wall time and the rest into the following free
 * slots. Previews are immutable and reserve nothing, so the ONLY commit is one SQL
 * transaction that confirms every preview through `confirm_post_schedule_plan`: one refusal
 * (a slot taken meanwhile, a claimed Post, a stale revision) leaves every entry unchanged.
 */
export async function reschedule(
  scope: ComposerScope,
  request: RescheduleRequest,
  depOverrides: Partial<ComposerDeps> = {},
): Promise<ComposerEntry[]> {
  const deps = resolveDeps(depOverrides);
  const ids = [...new Set(request.ids)];
  const loaded = await loadEntries(scope, ids);
  if (loaded.size !== ids.length) throw new ComposerDraftError('not_found', 404);
  requireComposerSend();
  const entries: ComposerEntry[] = [];
  for (const id of ids) entries.push(await schedulableEntry(scope, id));
  const charLimit = await deps.charLimit(scope.workspaceId);
  for (const entry of entries) {
    const blockers = partBlockers(entry.parts, entry.threadOptions, charLimit);
    if (blockers.length > 0) throw new ComposerDraftError('blocked', 400, { id: entry.id, blockers });
  }
  const accountId = await connectedAccountId(scope);

  const chosen: string[] = [];
  const previewIds: string[] = [];
  if (request.mode === 'next') {
    for (const entry of entries) {
      const planner = composerSlotPlanner({ notBefore: chosen.at(-1), extraBooked: chosen });
      const preview = await previewFor(scope, entry, accountId, { mode: 'next', displayTimezone: request.displayTimezone }, planner, deps,
        { notBefore: chosen.at(-1), extraBooked: chosen });
      chosen.push(preview.at);
      previewIds.push(preview.previewId);
    }
  } else {
    // `at` may lie beyond the auto horizon, so the following entries are booked as wall clocks
    // too: each takes the first whole minute at least one gap after the previous entry that
    // keeps the gap to every live reservation of this account.
    const booked = (await bookedInstants(scope, accountId, ids)).map((instant) => Date.parse(instant));
    for (const [index, entry] of entries.entries()) {
      let target: ScheduleTarget = {
        mode: 'at',
        localDate: request.localDate,
        localTime: request.localTime,
        timeZone: request.timeZone,
        ...(request.selectedOffsetMinutes !== undefined ? { selectedOffsetMinutes: request.selectedOffsetMinutes } : {}),
      };
      if (index > 0) {
        const instant = followingFreeMinute(Date.parse(chosen[index - 1]) + GAP_MS, [...booked, ...chosen.map((at) => Date.parse(at))]);
        target = wallClockOf(instant, request.timeZone);
      }
      const preview = await previewFor(scope, entry, accountId, target, composerSlotPlanner(), deps);
      chosen.push(preview.at);
      previewIds.push(preview.previewId);
    }
  }

  const items = await Promise.all(previewIds.map(async (previewId) => {
    const stored = await storedPreview(scope, previewId);
    if (!stored) throw new ComposerDraftError('stale_preview', 409);
    return { previewId, digest: stored.digest, expectedPlanRevision: stored.expected_plan_revision };
  }));
  const { data, error } = await createAdminSupabase().rpc('confirm_composer_schedule_batch', {
    p_user_id: scope.userId,
    p_workspace_id: scope.workspaceId,
    p_project_id: scope.projectId,
    p_items: items,
    p_action_id: randomUUID(),
    p_now: (deps.schedule.now?.() ?? new Date()).toISOString(),
  });
  if (error) {
    try {
      rethrowSql(error);
    } catch (mapped) {
      throw scheduleFailure(mapped);
    }
  }
  if (data?.refused) throw new ComposerDraftError('stale_preview', 409);
  const settled = await loadEntries(scope, ids);
  return ids.flatMap((id) => settled.get(id) ?? []);
}

// ─── publish now ──────────────────────────────────────────────────────────────

const PUBLISH_PREVIEW_ERRORS: ComposerErrorCode[] = [
  'not_connected', 'token_expired', 'image_not_ready', 'project_url_missing', 'publish_in_progress',
];

export async function publishPreview(
  scope: ComposerScope,
  id: string,
  depOverrides: Partial<ComposerDeps> = {},
): Promise<PublishPreviewResponse> {
  const deps = resolveDeps(depOverrides);
  const current = await getEntry(scope, id);
  requireComposerSend();
  if (current.status !== 'draft') throw new ComposerDraftError('not_publishable', 409);
  const entry = await schedulableEntry(scope, id);
  const { data, error } = await createAdminSupabase().rpc('preview_composer_entry_publication', {
    p_user_id: scope.userId,
    p_workspace_id: scope.workspaceId,
    p_project_id: scope.projectId,
    p_post_id: id,
  }).single();
  if (error) {
    const code = PUBLISH_PREVIEW_ERRORS.find((candidate) => error.message.includes(candidate));
    if (code) {
      await abandonNativeReplyForPost({ ...scope, postId: id });
      throw new ComposerDraftError(code, 409);
    }
    if (error.message.includes('post_not_found')) throw new ComposerDraftError('not_found', 404);
    throw new Error(`composer publish preview failed: ${error.message}`);
  }
  // The response describes what was FROZEN into the preview: the texts X will receive (with
  // numbering and the finisher) and each part's media, read back from `xParts`.
  const preview = data as { id: string; payload: TargetPayload };
  const frozen = preview.payload.xParts ?? [];
  const posted = postedTexts(frozen.map((part) => part.text), preview.payload.xThreadOptions ?? entry.threadOptions);
  const charLimit = await deps.charLimit(scope.workspaceId);
  return {
    previewId: preview.id,
    parts: frozen.map((part, index) => ({
      text: posted[index],
      weightedLength: weightedLength('x', posted[index]),
      photos: part.photos?.length ?? 0,
      gif: part.gif !== undefined,
      poll: part.poll !== undefined,
    })),
    blockers: partBlockers(entry.parts, entry.threadOptions, charLimit),
  };
}

/**
 * Publish {previewId}: refused while a blocker exists, then ONE claim + publish-core run.
 * A repeated submit or a failed/interrupted attempt resolves through the existing replay and
 * resume path, so a part already on X is never posted again.
 */
export async function publish(
  scope: ComposerScope,
  id: string,
  previewId: string,
  depOverrides: Partial<ComposerDeps> = {},
): Promise<ComposerEntry> {
  const deps = resolveDeps(depOverrides);
  const entry = await getEntry(scope, id);
  requireComposerSend();
  if (entry.status === 'sent') return entry;
  if (entry.status === 'scheduled') throw new ComposerDraftError('not_publishable', 409);
  if (entry.status === 'draft') {
    const blockers = partBlockers(entry.parts, entry.threadOptions, await deps.charLimit(scope.workspaceId));
    if (blockers.length > 0) throw new ComposerDraftError('blocked', 400, { blockers });
  }
  const result = await publishComposerEntry({ ...scope, postId: id, previewId }, deps.publish);
  if (result.status === 'not_connected') throw new ComposerDraftError('not_connected', 409);
  if (result.status === 'failed' && ['publish_preview_changed', 'draft_snapshot_changed', 'reply_abandoned', 'reply_send_in_flight', 'reply_already_answered'].includes(result.error)) {
    throw new ComposerDraftError('stale_preview', 409);
  }
  if (result.status === 'failed' && result.error === 'image_not_ready') throw new ComposerDraftError('image_not_ready', 409);
  // A failure that provably posted nothing returns the entry to Drafts with the X error text.
  if (result.status !== 'published' && result.status !== 'in_progress') await settleFailure(scope, id);
  return getEntry(scope, id);
}

/**
 * POST publish/retry for a FAILED entry whose attempt reached X at least partly (or whose
 * outcome is unknown): the existing publish-core retry resumes from the recorded steps, so a
 * part already on X is never posted again. A failure that posted nothing becomes a draft.
 */
export async function publishRetry(
  scope: ComposerScope,
  id: string,
  depOverrides: Partial<ComposerDeps> = {},
): Promise<ComposerEntry> {
  const deps = resolveDeps(depOverrides);
  const entry = await getEntry(scope, id);
  requireComposerSend();
  if (entry.status !== 'failed') throw new ComposerDraftError('not_publishable', 409);
  if (await settleFailure(scope, id)) return getEntry(scope, id);
  const result = await retryComposerEntry({ ...scope, postId: id }, deps.publish);
  if (result.status === 'not_connected' || result.status === 'token_expired') throw new ComposerDraftError(result.status, 409);
  if (result.status === 'account_identity_unproven' || result.status === 'different_x_account') {
    throw new ComposerDraftError('account_not_ready', 409, { reason: result.status });
  }
  if (result.status === 'failed' && result.error === 'publish_outcome_unknown') {
    throw new ComposerDraftError('not_publishable', 409, { reason: 'outcome_unknown' });
  }
  return getEntry(scope, id);
}
