


import 'server-only';
import { createAdminSupabase } from '@/lib/services/supabase';
import { isXSendDisabled } from '@/lib/services/x-publish-mode';
import { readComposerReplyBinding } from '@/lib/composer/reply-conversation';
import { readPostImagePreviews } from '@/lib/services/post-images';
import { clearDisabledProductLink } from '@/lib/services/post-link';
import { PostImageError } from '@/lib/services/post-image-decoder';
import { publishClaimedPost, runTarget, type PostRow, type PostTargetRow } from '@/lib/publish-core';
import type { SocialAccountRow } from '@/lib/platforms/types';
import { logEvent, logWarn } from '@/lib/log';
import { productLinkEnabled } from '@/lib/dashboard-flags';
import { readQueueSchedule } from '@/lib/queue/schedule-service';
import { expandSlots } from '@/lib/queue/schedule-model';
import {
  autoSearchLocalDates,
  autoWindow,
  localDayWindow,
  localDateOf,
  localWallTime,
  resolveWallClock,
} from '@/lib/posts/schedule-time';
import {
  projectPlanView,
  type SchedulePlanRow,
  type SchedulePostRow,
  type ScheduleTargetRow,
} from '@/lib/posts/schedule-view';
import {
  SCHEDULE_AUTO_GAP_MINUTES,
  SCHEDULE_AUTO_SEARCH_DAYS,
  type AttentionResponse,
  type AutoConstraints,
  type CalendarResponse,
  type ConfirmScheduleRequest,
  type DstCandidate,
  type OrderedAsset,
  type OrderedAssetInput,
  type PlanActionRequest,
  type PlanResponse,
  type PlanStatus,
  type PlanView,
  type Preview,
  type PreviewResponse,
  type PublicationIntent,
  type ReadAttentionQuery,
  type ReadCalendarQuery,
  type SchedulePreviewRequest,
  type ScheduleErrorCode,
  type SlotPlanner,
} from '@/lib/posts/schedule-wire';

export type ScheduleScope = { userId: string; workspaceId: string; projectId: string };



export type ScheduleErrorDetails = {
  reason?: string;
  candidates?: DstCandidate[];
  searchedLocalDates?: { from: string; to: string };
};

/** Every user-visible failure of this module, in the frozen vocabulary. */
export class ScheduleError extends Error {
  constructor(
    public readonly code: ScheduleErrorCode,
    public readonly details?: ScheduleErrorDetails,
    public readonly currentPlan?: PlanView,
  ) {
    super(`schedule_error: ${code}`);
    this.name = 'ScheduleError';
  }
}



export class SlotPlannerUnavailableError extends Error {
  constructor() {
    super('slot_planner_unavailable');
    this.name = 'SlotPlannerUnavailableError';
  }
}

/** SQL exception message -> frozen error code. Unmapped messages stay real failures. */
const SQL_ERROR_CODES: Record<string, ScheduleErrorCode> = {
  schedule_not_found: 'NOT_FOUND',
  schedule_revision_conflict: 'REVISION_CONFLICT',
  schedule_action_conflict: 'REVISION_CONFLICT',
  schedule_slot_conflict: 'SLOT_CONFLICT',
  schedule_invalid_time: 'INVALID_TIME',
  schedule_asset_not_ready: 'ASSET_NOT_READY',
  schedule_link_unavailable: 'ASSET_NOT_READY',
  schedule_account_not_ready: 'ACCOUNT_NOT_READY',
  schedule_account_identity_unproven: 'ACCOUNT_NOT_READY',
  schedule_different_x_account: 'ACCOUNT_NOT_READY',
  schedule_stale_preview: 'STALE_PREVIEW',
  schedule_claimed: 'CLAIMED',
  schedule_outcome_unknown: 'OUTCOME_UNKNOWN',
};

const SQL_ERROR_REASONS: Record<string, string> = {
  schedule_link_unavailable: 'project_url_missing',
  schedule_account_identity_unproven: 'account_identity_unproven',
  schedule_different_x_account: 'different_x_account',
  schedule_action_conflict: 'action_payload_changed',
};

 
export function rethrowSql(error: { message: string }): never {
  for (const [needle, code] of Object.entries(SQL_ERROR_CODES)) {
    if (error.message.includes(needle)) {
      const reason = SQL_ERROR_REASONS[needle];
      throw new ScheduleError(code, reason ? { reason } : undefined);
    }
  }
  throw new Error(`schedule sql failed: ${error.message}`);
}

export type ScheduleDeps = {
  now: () => Date;
  planSlot?: SlotPlanner;
  randomSeed: () => number;
  /** Composer next-slot allocation only; not a client wire field. */
  queueBooking?: { excludePostIds?: readonly string[]; notBefore?: string; extraBooked?: readonly string[] };
};

function resolveDeps(overrides: Partial<ScheduleDeps> = {}): ScheduleDeps {
  return {
    now: overrides.now ?? (() => new Date()),
    planSlot: overrides.planSlot,
    randomSeed: overrides.randomSeed ?? (() => Math.floor(Math.random() * 2 ** 31)),
    queueBooking: overrides.queueBooking,
  };
}



function requireSlotPlanner(deps: ScheduleDeps): SlotPlanner {
  if (!deps.planSlot) throw new SlotPlannerUnavailableError();
  return deps.planSlot;
}

const PLAN_COLUMNS = [
  'id', 'post_id', 'user_id', 'workspace_id', 'project_id', 'account_id', 'plan_revision',
  'approved_revision', 'approved_media_revision', 'approved_link_revision', 'instant_utc',
  'display_timezone', 'input_local', 'auto_constraints', 'content', 'ordered_assets',
  'publication_intent', 'link_choice', 'payload', 'preview_digest', 'lifecycle',
  'working_revision', 'working_content',
].join(',');

const TARGET_COLUMNS = [
  'id', 'account_id', 'status', 'error_code', 'error_message', 'segment_state', 'dispatch_state',
  'remote_post_id', 'permalink', 'published_at',
].join(',');

const POST_COLUMNS = 'id,status,draft_revision,media_revision,product_link_revision,source_text';

type AccountProjectionRow = {
  id: string;
  workspace_id: string;
  platform: string;
  account_ref: string;
  status: string;
  disconnected_at: string | null;
  meta: Record<string, unknown> | null;
};

type AccountBindingReason =
  | 'account_not_ready'
  | 'account_identity_unproven'
  | 'different_x_account';

type PlanContext = {
  plan: SchedulePlanRow;
  post: SchedulePostRow;
  target: ScheduleTargetRow | null;
  accountRef: string;
  accountReason: AccountBindingReason | null;
  recoveryAccountId: string | null;
};

const ACCOUNT_PROJECTION_COLUMNS = 'id,workspace_id,platform,account_ref,status,disconnected_at,meta';

function externalXId(account: AccountProjectionRow | undefined): string | null {
  const value = account?.meta?.xUserId;
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function accountBinding(
  bound: AccountProjectionRow | undefined,
  candidates: AccountProjectionRow[],
  workspaceId: string,
  targetAccountId: string | undefined,
  planAccountId: string,
): { reason: AccountBindingReason | null; recoveryAccountId: string | null } {
  if (
    !bound
    || bound.workspace_id !== workspaceId
    || bound.platform !== 'x'
    || targetAccountId !== planAccountId
  ) {
    return { reason: 'account_identity_unproven', recoveryAccountId: null };
  }
  const boundIdentity = externalXId(bound);
  if (!boundIdentity) {
    return { reason: 'account_identity_unproven', recoveryAccountId: null };
  }
  if (bound.disconnected_at === null && bound.status !== 'expired') {
    return { reason: null, recoveryAccountId: null };
  }
  const live = candidates.filter((candidate) => (
    candidate.id !== planAccountId
    && candidate.workspace_id === workspaceId
    && candidate.platform === 'x'
    && candidate.disconnected_at === null
    && candidate.status !== 'expired'
  ));
  if (live.length === 0) return { reason: 'account_not_ready', recoveryAccountId: null };
  const sameIdentity = live.find((candidate) => externalXId(candidate) === boundIdentity);
  if (sameIdentity) {
    return { reason: 'account_not_ready', recoveryAccountId: sameIdentity.id };
  }
  if (live.some((candidate) => externalXId(candidate) === null)) {
    return { reason: 'account_identity_unproven', recoveryAccountId: null };
  }
  return { reason: 'different_x_account', recoveryAccountId: null };
}

/**
 * The owner-scoped signed image projection. Presentation-only: it is never persisted and
 * never part of `previewDigest`, so a rotating signed URL cannot invalidate a preview.
 * A storage outage degrades to `previewUrl: null` instead of failing the whole read.
 */
async function projectAssets(
  scope: ScheduleScope,
  postId: string,
  stored: OrderedAssetInput[],
): Promise<OrderedAsset[]> {
  if (stored.length === 0) return [];
  try {
    const previews = await readPostImagePreviews(scope, postId);
    const byId = new Map(previews.map((image) => [image.assetId, image]));
    return stored.map((asset) => {
      const live = byId.get(asset.assetId);
      return {
        ...asset,
        previewUrl: live?.previewUrl ?? null,
        state: live?.state ?? 'error',
      };
    });
  } catch (error) {
    if (!(error instanceof PostImageError)) throw error;
    logWarn('schedule', 'asset_projection_unavailable', { postId, code: error.code });
    return stored.map((asset) => ({ ...asset, previewUrl: null, state: 'pending' as const }));
  }
}

async function loadPlanContext(
  scope: ScheduleScope,
  address: { planId?: string; postId?: string },
): Promise<PlanContext> {
  const admin = createAdminSupabase();
  const query = admin.from('post_schedule_plans').select(PLAN_COLUMNS)
    .eq('user_id', scope.userId).eq('workspace_id', scope.workspaceId).eq('project_id', scope.projectId);
  const { data: plan, error } = await (address.planId
    ? query.eq('id', address.planId)
    : query.eq('post_id', address.postId ?? '')).maybeSingle();
  if (error) throw new Error(`schedule plan read failed: ${error.message}`);
  // A foreign plan is indistinguishable from a missing one: no metadata leaks.
  if (!plan) throw new ScheduleError('NOT_FOUND');
  const planRow = plan as unknown as SchedulePlanRow;

  const [post, target, account, recoveryAccounts] = await Promise.all([
    admin.from('posts').select(POST_COLUMNS).eq('id', planRow.post_id).maybeSingle(),
    admin.from('post_targets').select(TARGET_COLUMNS).eq('post_id', planRow.post_id)
      .order('created_at', { ascending: true }).limit(1).maybeSingle(),
    admin.from('social_accounts').select(ACCOUNT_PROJECTION_COLUMNS)
      .eq('id', planRow.account_id).maybeSingle(),
    admin.from('social_accounts').select(ACCOUNT_PROJECTION_COLUMNS)
      .eq('workspace_id', scope.workspaceId).eq('platform', 'x')
      .is('disconnected_at', null).neq('status', 'expired'),
  ]);
  if (post.error) throw new Error(`schedule post read failed: ${post.error.message}`);
  if (target.error) throw new Error(`schedule target read failed: ${target.error.message}`);
  if (account.error || recoveryAccounts.error) {
    throw new Error('schedule account projection failed');
  }
  if (!post.data) throw new ScheduleError('NOT_FOUND');
  const targetRow = (target.data as unknown as ScheduleTargetRow | null) ?? null;
  const accountRow = account.data as unknown as AccountProjectionRow | undefined;
  const candidateRows = (recoveryAccounts.data ?? []) as unknown as AccountProjectionRow[];
  const binding = accountBinding(
    accountRow, candidateRows, scope.workspaceId, targetRow?.account_id, planRow.account_id,
  );
  return {
    plan: planRow,
    post: post.data as unknown as SchedulePostRow,
    target: targetRow,
    accountRef: accountRow?.account_ref ?? '',
    accountReason: binding.reason,
    recoveryAccountId: binding.recoveryAccountId,
  };
}

async function projectPlan(scope: ScheduleScope, context: PlanContext): Promise<PlanView> {
  return projectPlanView({
    ...context,
    assets: await projectAssets(scope, context.plan.post_id, context.plan.ordered_assets),
  });
}

// ─── reads ────────────────────────────────────────────────────────────────────

/** Calendar read over a half-open UTC range; only this owner's live plans. */
export async function readCalendar(
  scope: ScheduleScope,
  query: ReadCalendarQuery,
): Promise<CalendarResponse> {
  const admin = createAdminSupabase();
  let rows = admin.from('post_schedule_plans').select(PLAN_COLUMNS)
    .eq('user_id', scope.userId).eq('workspace_id', scope.workspaceId).eq('project_id', scope.projectId)
    .neq('lifecycle', 'canceled')
    .gte('instant_utc', new Date(query.fromUtc).toISOString())
    .lt('instant_utc', new Date(query.toUtc).toISOString())
    .order('instant_utc', { ascending: true });
  if (query.accountId) rows = rows.eq('account_id', query.accountId);
  const { data, error } = await rows;
  if (error) throw new Error(`schedule calendar read failed: ${error.message}`);
  return { items: await projectPlans(scope, (data ?? []) as unknown as SchedulePlanRow[]) };
}



export type PostScheduleProjection = { planId: string; scheduledAt: string; status: PlanStatus };

export async function readPostSchedules(
  scope: ScheduleScope,
  postIds: readonly string[],
): Promise<Record<string, PostScheduleProjection>> {
  const wanted = [...new Set(postIds)];
  if (wanted.length === 0) return {};
  const { data, error } = await createAdminSupabase().from('post_schedule_plans').select(PLAN_COLUMNS)
    .eq('user_id', scope.userId).eq('workspace_id', scope.workspaceId).eq('project_id', scope.projectId)
    .neq('lifecycle', 'canceled')
    .in('post_id', wanted);
  if (error) throw new Error(`schedule post plans read failed: ${error.message}`);
  const plans = await projectPlans(scope, (data ?? []) as unknown as SchedulePlanRow[]);
  return Object.fromEntries(plans.map((plan) => [plan.postId, {
    planId: plan.planId,
    scheduledAt: plan.instantUtc,
    status: plan.status,
  }]));
}

/**
 * The attention cursor is a KEYSET over `(instant_utc, plan id)`, not a bare instant: two
 * NeedsAttention plans can share an instant (manual scheduling imposes no gap), and a
 * bare `instant_utc > cursor` would drop the second one forever. Opaque to the client,
 * which only echoes `nextCursor` back.
 */
export function parseAttentionCursor(cursor: string): { instantUtc: string; planId: string } | null {
  const [instant, planId, ...rest] = cursor.split('|');
  // planId is interpolated into a PostgREST filter, so it must be a strict uuid.
  const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(planId ?? '');
  if (rest.length > 0 || !instant || !isUuid || Number.isNaN(Date.parse(instant))) return null;
  return { instantUtc: new Date(instant).toISOString(), planId };
}
const formatAttentionCursor = (plan: PlanView): string => `${plan.instantUtc}|${plan.planId}`;

/**
 * NeedsAttention across ALL dates, oldest first - a past failure is never hidden.
 *
 * Candidates include stored missed/dispatch evidence and a plan whose frozen account is
 * missing, retired, expired, or no longer matches its target binding. The projection stays
 * authoritative: a candidate that does not derive to NeedsAttention is dropped.
 */
export async function readAttention(
  scope: ScheduleScope,
  query: ReadAttentionQuery,
): Promise<AttentionResponse> {
  const admin = createAdminSupabase();
  let owned = admin.from('post_schedule_plans').select('id,post_id,account_id,lifecycle')
    .eq('user_id', scope.userId).eq('workspace_id', scope.workspaceId).eq('project_id', scope.projectId)
    .neq('lifecycle', 'canceled');
  if (query.accountId) owned = owned.eq('account_id', query.accountId);
  const { data: plans, error: ownedError } = await owned;
  if (ownedError) throw new Error(`schedule attention scope read failed: ${ownedError.message}`);
  const ownedPlans = (plans ?? []) as Array<{
    id: string; post_id: string; account_id: string; lifecycle: string;
  }>;
  if (ownedPlans.length === 0) return { items: [], nextCursor: null };

  const [evidence, accounts] = await Promise.all([
    admin.from('post_targets').select('post_id,account_id,status,dispatch_state')
      .in('post_id', ownedPlans.map((plan) => plan.post_id)),
    admin.from('social_accounts').select(ACCOUNT_PROJECTION_COLUMNS)
      .in('id', [...new Set(ownedPlans.map((plan) => plan.account_id))]),
  ]);
  if (evidence.error) throw new Error(`schedule attention evidence read failed: ${evidence.error.message}`);
  if (accounts.error) throw new Error(`schedule attention account read failed: ${accounts.error.message}`);
  const accountById = new Map(
    ((accounts.data ?? []) as unknown as AccountProjectionRow[]).map((account) => [account.id, account]),
  );
  const targetByPost = new Map(
    (evidence.data ?? []).map((target) => [target.post_id as string, target]),
  );
  const candidateIds = ownedPlans.filter((plan) => {
    const target = targetByPost.get(plan.post_id);
    const binding = accountBinding(
      accountById.get(plan.account_id), [], scope.workspaceId,
      target?.account_id as string | undefined, plan.account_id,
    );
    return plan.lifecycle === 'missed'
      || binding.reason !== null
      || target?.status === 'failed'
      || target?.status === 'skipped'
      || target?.dispatch_state !== null;
  }).map((plan) => plan.id);
  if (candidateIds.length === 0) return { items: [], nextCursor: null };

  let rows = admin.from('post_schedule_plans').select(PLAN_COLUMNS)
    .in('id', candidateIds)
    .order('instant_utc', { ascending: true })
    .order('id', { ascending: true })
    .limit(query.limit + 1);
  const keyset = query.cursor ? parseAttentionCursor(query.cursor) : null;
  if (query.cursor && !keyset) throw new ScheduleError('NOT_FOUND', { reason: 'invalid_cursor' });
  if (keyset) {
    rows = rows.or(
      `instant_utc.gt.${keyset.instantUtc},and(instant_utc.eq.${keyset.instantUtc},id.gt.${keyset.planId})`,
    );
  }
  const { data, error } = await rows;
  if (error) throw new Error(`schedule attention read failed: ${error.message}`);
  const projected = await projectPlans(scope, (data ?? []) as unknown as SchedulePlanRow[]);
  const attention = projected.filter((plan) => plan.status === 'NeedsAttention');
  const page = attention.slice(0, query.limit);
  return {
    items: page,
    nextCursor: attention.length > query.limit && page.length > 0
      ? formatAttentionCursor(page[page.length - 1])
      : null,
  };
}

async function projectPlans(scope: ScheduleScope, plans: SchedulePlanRow[]): Promise<PlanView[]> {
  const admin = createAdminSupabase();
  const postIds = [...new Set(plans.map((plan) => plan.post_id))];
  if (postIds.length === 0) return [];
  const boundAccountIds = [...new Set(plans.map((plan) => plan.account_id))];
  const [posts, targets, boundAccounts, recoveryAccounts] = await Promise.all([
    admin.from('posts').select(POST_COLUMNS).in('id', postIds),
    admin.from('post_targets').select(`post_id,${TARGET_COLUMNS}`).in('post_id', postIds)
      .order('created_at', { ascending: true }),
    admin.from('social_accounts').select(ACCOUNT_PROJECTION_COLUMNS).in('id', boundAccountIds),
    admin.from('social_accounts').select(ACCOUNT_PROJECTION_COLUMNS)
      .eq('workspace_id', scope.workspaceId).eq('platform', 'x')
      .is('disconnected_at', null).neq('status', 'expired'),
  ]);
  if (posts.error) throw new Error(`schedule posts read failed: ${posts.error.message}`);
  if (targets.error) throw new Error(`schedule targets read failed: ${targets.error.message}`);
  if (boundAccounts.error || recoveryAccounts.error) {
    throw new Error('schedule accounts read failed');
  }
  const postById = new Map((posts.data ?? []).map((post) => [post.id as string, post as unknown as SchedulePostRow]));
  // One named boundary type for the joined read instead of an inline cast per access.
  const targetRows = (targets.data ?? []) as unknown as Array<ScheduleTargetRow & { post_id: string }>;
  const targetByPost = new Map<string, ScheduleTargetRow>();
  for (const target of targetRows) {
    if (!targetByPost.has(target.post_id)) targetByPost.set(target.post_id, target);
  }
  const accountById = new Map(
    ((boundAccounts.data ?? []) as unknown as AccountProjectionRow[]).map((row) => [row.id, row]),
  );
  const candidateAccounts = (recoveryAccounts.data ?? []) as unknown as AccountProjectionRow[];
  const views: PlanView[] = [];
  for (const plan of plans) {
    const post = postById.get(plan.post_id);
    if (!post) continue;
    const target = targetByPost.get(plan.post_id) ?? null;
    const account = accountById.get(plan.account_id);
    const binding = accountBinding(
      account, candidateAccounts, scope.workspaceId, target?.account_id, plan.account_id,
    );
    views.push(projectPlanView({
      plan,
      post,
      target,
      accountRef: account?.account_ref ?? '',
      accountReason: binding.reason,
      recoveryAccountId: binding.recoveryAccountId,
      assets: await projectAssets(scope, plan.post_id, plan.ordered_assets),
    }));
  }
  return views;
}

// ─── previews ─────────────────────────────────────────────────────────────────

async function projectPreview(scope: ScheduleScope, row: PreviewRow, stale: boolean): Promise<Preview> {
  return {
    previewId: row.id,
    previewDigest: row.digest,
    kind: row.kind,
    postId: row.post_id,
    expectedRevision: row.expected_revision,
    ...(row.expected_plan_revision !== null ? { expectedPlanRevision: row.expected_plan_revision } : {}),
    accountId: row.account_id,
    content: row.content,
    orderedAssets: await projectAssets(scope, row.post_id, row.ordered_assets),
    publicationIntent: row.publication_intent,
     
    linkChoice: productLinkEnabled() ? row.link_choice : { kind: 'none' },
    instantUtc: new Date(row.instant_utc).toISOString(),
    displayTimezone: row.display_timezone,
    ...(row.input_local ? { inputLocal: row.input_local } : {}),
    ...(row.auto_constraints ? { autoConstraints: row.auto_constraints } : {}),
    stale,
  };
}

type PreviewRow = {
  id: string;
  post_id: string;
  account_id: string;
  kind: Preview['kind'];
  expected_revision: number;
  expected_media_revision: number;
  expected_link_revision: number;
  expected_plan_revision: number | null;
  content: string;
  ordered_assets: OrderedAssetInput[];
  publication_intent: PublicationIntent;
  link_choice: Preview['linkChoice'];
  instant_utc: string;
  display_timezone: string;
  input_local: Preview['inputLocal'] | null;
  auto_constraints: AutoConstraints | null;
  digest: string;
};

const PREVIEW_COLUMNS = [
  'id', 'post_id', 'account_id', 'kind', 'expected_revision', 'expected_media_revision',
  'expected_link_revision', 'expected_plan_revision', 'content', 'ordered_assets',
  'publication_intent', 'link_choice', 'instant_utc', 'display_timezone', 'input_local',
  'auto_constraints', 'digest',
].join(',');

/**
 * Manual preview | auto proposal (Shuffle) | reopen. The manual branch NEVER accepts a
 * ready-made instant: the server resolves the wall clock, so a spring-forward gap is
 * `INVALID_TIME` and a fall-back overlap is `DST_CHOICE_REQUIRED` with both offsets.
 */
export async function createSchedulePreview(
  scope: ScheduleScope,
  request: SchedulePreviewRequest,
  depOverrides: Partial<ScheduleDeps> = {},
): Promise<PreviewResponse> {
  const deps = resolveDeps(depOverrides);
  const admin = createAdminSupabase();
  if (request.mode === 'reopen') return reopenPreview(scope, request.previewId, request.displayTimezone, deps);

   
  // send-now with an exact-target intent, never planned standalone. The durable
  // conversation binding is the authority, so a client `publicationIntent` (including a
  // forged `standalone`) cannot bypass this; the check runs BEFORE any preview/plan RPC.
  const { data: ownedPost, error: ownedPostError } = await admin.from('posts').select('id,conversation_id,author_id')
    .eq('id', request.postId)
    .eq('workspace_id', scope.workspaceId)
    .eq('project_id', scope.projectId)
    .eq('author_id', scope.userId)
    .maybeSingle();
  // Fail closed: an unreadable guard read must not fall through to the plan RPC.
  if (ownedPostError) throw new Error(`schedule reply-binding guard read failed: ${ownedPostError.message}`);
  if (ownedPost?.conversation_id) {
    const binding = await readComposerReplyBinding(admin, {
      userId: scope.userId,
      workspaceId: scope.workspaceId,
      projectId: scope.projectId,
      conversationId: ownedPost.conversation_id,
    });
    if (binding) throw new ScheduleError('REPLY_NOT_SCHEDULABLE');
  }
   
  // preview would refuse a Post whose project lost its URL.
  await clearDisabledProductLink(scope, { id: request.postId });

  const now = deps.now();
  let instant: string;
  let inputLocal: Preview['inputLocal'] | null = null;
  let autoConstraints: AutoConstraints | null = null;
  let actionId: string | null = null;

  if (request.mode === 'manual') {
    const resolved = resolveWallClock({
      localDate: request.localDate,
      localTime: request.localTime,
      timeZone: request.timeZone,
      ...(request.selectedOffsetMinutes !== undefined
        ? { selectedOffsetMinutes: request.selectedOffsetMinutes }
        : {}),
    });
    if (resolved.outcome === 'invalid') throw new ScheduleError('INVALID_TIME');
    if (resolved.outcome === 'ambiguous') {
      throw new ScheduleError('DST_CHOICE_REQUIRED', { candidates: resolved.candidates });
    }
    instant = resolved.instantUtc;
    inputLocal = {
      localDate: request.localDate,
      localTime: request.localTime,
      timeZone: request.timeZone,
      selectedOffsetMinutes: resolved.offsetMinutes,
    };
  } else {
    // An unusable zone is refused before any replay read, exactly as before the search moved
    // into `proposeAutoSlot`.
    if (!autoWindow(now.getTime(), request.displayTimezone)
      || !autoSearchLocalDates(now.getTime(), request.displayTimezone, SCHEDULE_AUTO_SEARCH_DAYS)) {
      throw new ScheduleError('INVALID_TIME');
    }
    actionId = request.actionId;
    // The fast path is a FILTER, never a decision: it may only skip the planner when the
    // stored proposal matches this request's identity exactly. Every field the RPC
    // compares is repeated here as an equality filter, so a same-project actionId
    // carrying a DIFFERENT payload simply MISSES and falls through to
    // `create_post_schedule_preview`, which authorizes, locks and raises the conflict.
    // The RPC stays the single authority; this query must never pre-empt it.
    let replayQuery = admin.from('post_schedule_previews').select(PREVIEW_COLUMNS)
      .eq('user_id', scope.userId).eq('workspace_id', scope.workspaceId)
      .eq('project_id', scope.projectId).eq('action_id', request.actionId)
      .eq('post_id', request.postId).eq('account_id', request.accountId)
      .eq('kind', 'auto').eq('expected_revision', request.expectedRevision)
      .eq('display_timezone', request.displayTimezone);
    replayQuery = request.expectedPlanRevision === undefined || request.expectedPlanRevision === null
      ? replayQuery.is('expected_plan_revision', null)
      : replayQuery.eq('expected_plan_revision', request.expectedPlanRevision);
    const replay = await replayQuery.maybeSingle();
    if (replay.error) throw new Error(`schedule preview replay read failed: ${replay.error.message}`);
    // A repeated Shuffle actionId returns the same immutable proposal, never a new slot.
    if (replay.data) {
      return { preview: await projectPreview(scope, replay.data as unknown as PreviewRow, false) };
    }
    const proposal = await proposeAutoSlot(scope, {
      accountId: request.accountId,
      displayTimezone: request.displayTimezone,
      excludePostIds: [request.postId],
      ...(deps.queueBooking ? { queueBooking: deps.queueBooking } : {}),
    }, deps);
    autoConstraints = proposal.autoConstraints;
    instant = proposal.instantUtc;
  }

  const { data, error } = await admin.rpc('create_post_schedule_preview', {
    p_user_id: scope.userId,
    p_workspace_id: scope.workspaceId,
    p_project_id: scope.projectId,
    p_post_id: request.postId,
    p_expected_revision: request.expectedRevision,
    p_account_id: request.accountId,
    p_kind: request.mode === 'manual' ? 'manual' : 'auto',
    p_instant: instant,
    p_display_timezone: request.mode === 'manual' ? request.timeZone : request.displayTimezone,
    p_input_local: inputLocal,
    p_auto_constraints: autoConstraints,
    p_expected_plan_revision: request.expectedPlanRevision ?? null,
    p_action_id: actionId,
    p_now: now.toISOString(),
  });
  if (error) rethrowSql(error);
  const row = data as unknown as PreviewRow;
  logEvent('schedule', 'preview', { postId: row.post_id, previewId: row.id, kind: row.kind });
  return { preview: await projectPreview(scope, row, false) };
}

export type AutoSlotProposal = { instantUtc: string; autoConstraints: AutoConstraints };



export async function proposeAutoSlot(
  scope: ScheduleScope,
  input: {
    accountId: string; displayTimezone: string; excludePostIds: readonly string[];
    queueBooking?: ScheduleDeps['queueBooking'];
  },
  depOverrides: Partial<ScheduleDeps> = {},
): Promise<AutoSlotProposal> {
  const deps = resolveDeps(depOverrides);
  const now = deps.now();
  if (input.queueBooking) {
    const schedule = await readQueueSchedule(scope, input.accountId);
    if (schedule?.rows.some((row) => row.days.some(Boolean))) {
      const booked = (await bookedInstants(scope, input.accountId, input.queueBooking.excludePostIds ?? input.excludePostIds))
        .concat(input.queueBooking.extraBooked ?? []).map((at) => Date.parse(at));
      const after = new Date(Math.max(now.getTime(), input.queueBooking.notBefore ? Date.parse(input.queueBooking.notBefore) : 0));
      const horizon = new Date(now.getTime() + 730 * 86_400_000);
      const instantUtc = expandSlots(schedule.rows, schedule.timeZone, after, horizon)
        .find((slot) => booked.every((at) => Math.abs(at - Date.parse(slot)) >= SCHEDULE_AUTO_GAP_MINUTES * 60_000));
      if (!instantUtc) throw new ScheduleError('NO_FIT');
      const instant = Date.parse(instantUtc);
      const localDate = localDateOf(instant, schedule.timeZone)!;
      const window = localDayWindow(localDate, schedule.timeZone)!;
      return {
        instantUtc,
        autoConstraints: {
          localDates: [localDate], windowStart: window.windowStart, windowEnd: window.windowEnd,
          gapMinutes: SCHEDULE_AUTO_GAP_MINUTES,
          queueSlot: {
            scheduleRevision: schedule.revision,
            slotLocal: `${localDate}T${localWallTime(instant, schedule.timeZone)}`,
            timeZone: schedule.timeZone,
          },
        },
      };
    }
  }
  

  const today = autoWindow(now.getTime(), input.displayTimezone);
  const searchedDates = autoSearchLocalDates(now.getTime(), input.displayTimezone, SCHEDULE_AUTO_SEARCH_DAYS);
  if (!today || !searchedDates) throw new ScheduleError('INVALID_TIME');
  const planner = requireSlotPlanner(deps);
  /*
   * Occupancy is read ONCE for the whole walk and the planner stays pure and IO-free:
   * the search is a bounded in-process loop over at most `SCHEDULE_AUTO_SEARCH_DAYS`
   * local dates, never one request per day.
   *
   * The planner takes LOCAL wall-clock bounds `HH:mm` in `timezone`, not the ISO instants
   * the wire persists. Today opens at now's local time; every later date opens at its own
   * first instant, which its contract spells `00:00`. `windowEnd` is always the next local
   * midnight, exactly as the planner requires.
   */
  const authorizedBookedInstants = await bookedInstants(scope, input.accountId, input.excludePostIds);
  const randomSeed = deps.randomSeed();
  let chosen: { instantUtc: string; localDate: string } | null = null;
  for (const localDate of searchedDates) {
    const proposal = planner({
      nowUtc: now.toISOString(),
      localDates: [localDate],
      windowStart: localDate === today.localDate ? localWallTime(now.getTime(), input.displayTimezone) : '00:00',
      windowEnd: '00:00',
      gapMinutes: SCHEDULE_AUTO_GAP_MINUTES,
      timezone: input.displayTimezone,
      authorizedBookedInstants,
      randomSeed,
    });
    if (!('code' in proposal)) {
      chosen = { instantUtc: proposal.instantUtc, localDate };
      break;
    }
  }
  // An exhausted horizon is a NO-AVAILABILITY answer that names what was searched, so the
  // client never claims "today is full" for a two-week walk - and never confuses it with
  // a transport failure, which has no server verdict at all.
  if (!chosen) {
    throw new ScheduleError('NO_FIT', {
      searchedLocalDates: { from: searchedDates[0], to: searchedDates[searchedDates.length - 1] },
    });
  }
  // The frozen constraints describe the day the proposal LANDED on, so the immutable
  // preview and its digest stay truthful for a later date as well.
  const chosenWindow = localDayWindow(chosen.localDate, input.displayTimezone);
  if (!chosenWindow) throw new ScheduleError('INVALID_TIME');
  return {
    instantUtc: chosen.instantUtc,
    autoConstraints: {
      localDates: [chosen.localDate],
      windowStart: chosen.localDate === today.localDate ? today.windowStart : chosenWindow.windowStart,
      windowEnd: chosenWindow.windowEnd,
      // Server-set: a client can neither lower the gap nor widen the horizon.
      gapMinutes: SCHEDULE_AUTO_GAP_MINUTES,
    },
  };
}



export async function bookedInstants(
  scope: ScheduleScope,
  accountId: string,
  excludePostIds: readonly string[],
): Promise<string[]> {
  const excluded = new Set(excludePostIds);
  const { data, error } = await createAdminSupabase()
    .from('post_schedule_plans').select('post_id,instant_utc')
    .eq('user_id', scope.userId).eq('workspace_id', scope.workspaceId)
    .eq('account_id', accountId).neq('lifecycle', 'canceled');
  if (error) throw new Error(`schedule occupancy read failed: ${error.message}`);
  return (data ?? [])
    .filter((row) => !excluded.has(row.post_id as string))
    .map((row) => new Date(row.instant_utc as string).toISOString());
}

/** Reopen returns the SAME preview with a staleness flag; it never re-randomizes. */
async function reopenPreview(
  scope: ScheduleScope,
  previewId: string,
  displayTimezone: string | undefined,
  deps: ScheduleDeps,
): Promise<PreviewResponse> {
  const admin = createAdminSupabase();
  const { data, error } = await admin.from('post_schedule_previews').select(PREVIEW_COLUMNS)
    .eq('id', previewId).eq('user_id', scope.userId).eq('workspace_id', scope.workspaceId)
    .eq('project_id', scope.projectId).maybeSingle();
  if (error) throw new Error(`schedule preview read failed: ${error.message}`);
  if (!data) throw new ScheduleError('NOT_FOUND');
  const row = data as unknown as PreviewRow;

  const [post, plan] = await Promise.all([
    admin.from('posts').select(POST_COLUMNS).eq('id', row.post_id).maybeSingle(),
    admin.from('post_schedule_plans').select('plan_revision,lifecycle').eq('post_id', row.post_id).maybeSingle(),
  ]);
  if (post.error) throw new Error(`schedule preview post read failed: ${post.error.message}`);
  const postRow = post.data as unknown as SchedulePostRow | null;
  const planRow = plan.data as { plan_revision: number; lifecycle: string } | null;
  const stale = !postRow
    || (postRow.draft_revision ?? 0) !== row.expected_revision

    || postRow.media_revision !== row.expected_media_revision
    || postRow.product_link_revision !== row.expected_link_revision
    || Date.parse(row.instant_utc) <= deps.now().getTime()
    || (row.expected_plan_revision ?? null) !== (planRow && planRow.lifecycle !== 'canceled' ? planRow.plan_revision : null);
  // A display-only zone switch keeps the approved instant; moving the wall clock needs a
  // new preview, which is a separate manual request.
  return {
    preview: {
      ...(await projectPreview(scope, row, stale)),
      displayTimezone: displayTimezone ?? row.display_timezone,
    },
  };
}

// ─── confirm / apply / reschedule ─────────────────────────────────────────────

export function requireXScheduleSend(): void {
  if (isXSendDisabled()) throw new ScheduleError('X_SEND_DISABLED');
}

export async function confirmSchedulePlan(
  scope: ScheduleScope,
  request: ConfirmScheduleRequest,
  depOverrides: Partial<ScheduleDeps> = {},
): Promise<PlanResponse> {
  requireXScheduleSend();
  const deps = resolveDeps(depOverrides);
  const admin = createAdminSupabase();
  

  const pending = await admin.from('post_schedule_previews')
    .select('kind,instant_utc,display_timezone,created_at,auto_constraints')
    .eq('id', request.previewId).eq('user_id', scope.userId)
    .eq('workspace_id', scope.workspaceId).eq('project_id', scope.projectId).maybeSingle();
  if (pending.error) throw new Error(`schedule confirm preview read failed: ${pending.error.message}`);
  const proposal = pending.data as {
    kind: string; instant_utc: string; display_timezone: string; created_at: string; auto_constraints: AutoConstraints | null;
  } | null;
  if (proposal?.kind === 'auto') {
    const mintedAt = Date.parse(proposal.created_at);
    const queueSlot = proposal.auto_constraints?.queueSlot;
    if (queueSlot) {
      const instant = Date.parse(proposal.instant_utc);
      if (!Number.isFinite(mintedAt) || instant >= mintedAt + 730 * 86_400_000) throw new ScheduleError('NO_FIT');
    }
    const searched = Number.isFinite(mintedAt)
      ? autoSearchLocalDates(mintedAt, proposal.display_timezone, SCHEDULE_AUTO_SEARCH_DAYS)
      : null;
    const landing = localDateOf(Date.parse(proposal.instant_utc), proposal.display_timezone);
    if (!queueSlot && (!searched || !landing || !searched.includes(landing))) {
      throw new ScheduleError('NO_FIT', searched
        ? { searchedLocalDates: { from: searched[0], to: searched[searched.length - 1] } }
        : undefined);
    }
  }
  const { data, error } = await admin.rpc('confirm_post_schedule_plan', {
    p_user_id: scope.userId,
    p_workspace_id: scope.workspaceId,
    p_project_id: scope.projectId,
    p_preview_id: request.previewId,
    p_digest: request.previewDigest,
    p_action_id: request.actionId,
    p_expected_plan_revision: request.expectedPlanRevision ?? null,
    p_now: deps.now().toISOString(),
  });
  if (error) rethrowSql(error);
  if (data?.refused) throw new ScheduleError('STALE_PREVIEW', { reason: data.refused });
  const result = data as { planId: string; replayed: boolean };
  const context = await loadPlanContext(scope, { planId: result.planId });
  logEvent('schedule', 'confirm', {
    postId: context.plan.post_id,
    planId: result.planId,
    replayed: result.replayed,
  });
  return { plan: await projectPlan(scope, context), replayed: result.replayed };
}

// ─── plan actions ─────────────────────────────────────────────────────────────

export async function runPlanAction(
  scope: ScheduleScope,
  request: PlanActionRequest,
  depOverrides: Partial<ScheduleDeps> = {},
): Promise<PlanResponse> {
  const deps = resolveDeps(depOverrides);
  if (request.action === 'publishNow' || request.action === 'retry' || request.action === 'retryRemaining') {
    requireXScheduleSend();
    return request.action === 'publishNow' ? publishPlanNow(scope, request, deps) : retryPlanDispatch(scope, request, deps);
  }
  const admin = createAdminSupabase();
  if (request.action === 'cancel') {
    const { data, error } = await admin.rpc('cancel_post_schedule_plan', {
      p_user_id: scope.userId,
      p_workspace_id: scope.workspaceId,
      p_project_id: scope.projectId,
      p_plan_id: request.planId,
      p_expected_plan_revision: request.expectedPlanRevision,
      p_action_id: request.actionId,
    });
    if (error) rethrowSql(error);
    const result = data as { planId: string; replayed: boolean };
    logEvent('schedule', 'cancel', { planId: result.planId, replayed: result.replayed });
    return {
      plan: await projectPlan(scope, await loadPlanContext(scope, { planId: result.planId })),
      replayed: result.replayed,
    };
  }

  if (request.action === 'saveWorking') {
    const { data, error } = await admin.rpc('save_post_schedule_working', {
      p_user_id: scope.userId,
      p_workspace_id: scope.workspaceId,
      p_project_id: scope.projectId,
      p_plan_id: request.planId,
      p_expected_plan_revision: request.expectedPlanRevision,
      p_action_id: request.actionId,
      p_content: request.content,
      p_ordered_assets: request.orderedAssets,
      p_publication_intent: request.publicationIntent,
      p_link_choice: request.linkChoice,
    });
    if (error) rethrowSql(error);
    const result = data as { planId: string; replayed: boolean };
    return {
      plan: await projectPlan(scope, await loadPlanContext(scope, { planId: result.planId })),
      replayed: result.replayed,
    };
  }

  if (request.action === 'applyWorking') {
    const { data, error } = await admin.rpc('apply_post_schedule_working', {
      p_user_id: scope.userId,
      p_workspace_id: scope.workspaceId,
      p_project_id: scope.projectId,
      p_plan_id: request.planId,
      p_expected_plan_revision: request.expectedPlanRevision,
      p_expected_post_revision: request.expectedPostRevision,
      p_action_id: request.actionId,
      p_now: deps.now().toISOString(),
    });
    if (error) rethrowSql(error);
    if (data?.refused) throw new ScheduleError('STALE_PREVIEW', { reason: data.refused });
    const result = data as { planId: string; replayed: boolean };
    logEvent('schedule', 'apply_working', { planId: result.planId, replayed: result.replayed });
    return {
      plan: await projectPlan(scope, await loadPlanContext(scope, { planId: result.planId })),
      replayed: result.replayed,
    };
  }

  if (request.action === 'recoverAccount') {
    const { data, error } = await admin.rpc('recover_post_schedule_account', {
      p_user_id: scope.userId,
      p_workspace_id: scope.workspaceId,
      p_project_id: scope.projectId,
      p_plan_id: request.planId,
      p_expected_plan_revision: request.expectedPlanRevision,
      p_expected_account_id: request.expectedAccountId,
      p_replacement_account_id: request.replacementAccountId,
      p_action_id: request.actionId,
    });
    if (error) rethrowSql(error);
    const result = data as { planId: string; replayed: boolean };
    logEvent('schedule', 'recover_account', {
      planId: result.planId,
      accountId: request.expectedAccountId,
      replacementAccountId: request.replacementAccountId,
      replayed: result.replayed,
    });
    return {
      plan: await projectPlan(scope, await loadPlanContext(scope, { planId: result.planId })),
      replayed: result.replayed,
    };
  }

  return reconcileStatus(scope, request, deps);
}

/**
 * r10 `publishNow`: explicit user consent to dispatch THIS approved plan immediately.
 *
 * The SQL claim performs the plan/Post CAS, the same readiness checks the cron dispatch
 * performs, the conditional claim and the actionId record in ONE transaction - so two
 * clicks produce one attempt, and a refusal rolls back without leaving a ledger row that
 * would mask a later legitimate attempt. The frozen payload is never rebuilt.
 */
async function publishPlanNow(
  scope: ScheduleScope,
  request: Extract<PlanActionRequest, { action: 'publishNow' }>,
  deps: ScheduleDeps,
): Promise<PlanResponse> {
  const { data, error } = await createAdminSupabase().rpc('claim_post_schedule_publish_now', {
    p_user_id: scope.userId,
    p_workspace_id: scope.workspaceId,
    p_project_id: scope.projectId,
    p_plan_id: request.planId,
    p_expected_plan_revision: request.expectedPlanRevision,
    p_action_id: request.actionId,
    p_now: deps.now().toISOString(),
  });
  if (error) rethrowSql(error);
  if (data?.refused) throw new ScheduleError('STALE_PREVIEW', { reason: data.refused });
  const claim = data as { planId: string; postId: string; replayed: boolean };
  if (!claim.replayed) {
    // The identical executor the cron uses: durable stored assets, readiness re-read per
    // target immediately before the attempt, frozen payload byte-identical.
    await publishClaimedPost(claim.postId);
    logEvent('schedule', 'publish_now', { planId: claim.planId, postId: claim.postId });
  }
  return {
    plan: await projectPlan(scope, await loadPlanContext(scope, { planId: request.planId })),
    replayed: claim.replayed,
  };
}



async function retryPlanDispatch(
  scope: ScheduleScope,
  request: Extract<PlanActionRequest, { action: 'retry' | 'retryRemaining' }>,
  deps: ScheduleDeps,
): Promise<PlanResponse> {
  const admin = createAdminSupabase();
  const before = await loadPlanContext(scope, { planId: request.planId });

  // REPLAY BEFORE ELIGIBILITY: after a successful retry the plan is Published, so an
  // eligibility-first check would reject the replay of the very attempt that succeeded and
  // push a client that lost the response into a second dispatch.
  //
  // The replay must be the FIRST recorded outcome of the SAME request, so the comparison
  // binds operation, project, plan and expected revision - the exact identity the claim
  // RPC persisted. Anything else (a reused id for another plan or project, or the same id
  // with a moved revision) is a conflict, never a silent 200.
  const recorded = await admin.from('post_schedule_actions').select('operation,result')
    .eq('user_id', scope.userId).eq('action_id', request.actionId).maybeSingle();
  if (recorded.error) throw new Error(`schedule action read failed: ${recorded.error.message}`);
  if (recorded.data) {
    const first = (recorded.data.result ?? {}) as {
      planId?: string; projectId?: string; expectedPlanRevision?: number;
    };
    const sameRequest = recorded.data.operation === request.action
      && first.planId === request.planId
      && first.projectId === scope.projectId
      && first.expectedPlanRevision === request.expectedPlanRevision;
    if (!sameRequest) {
      throw new ScheduleError('REVISION_CONFLICT', { reason: 'action_payload_changed' });
    }
    return { plan: await projectPlan(scope, before), replayed: true };
  }

  const view = await projectPlan(scope, before);
  // The server-derived action list is authoritative. Preserve each typed refusal instead
  // of collapsing a stale card into an unrelated revision conflict.
  if (!view.allowedActions.includes(request.action)) {
    if (view.outcome === 'unknown') throw new ScheduleError('OUTCOME_UNKNOWN', undefined, view);
    if (view.reason === 'account_not_ready') {
      throw new ScheduleError('ACCOUNT_NOT_READY', undefined, view);
    }
    if (view.reason === 'account_identity_unproven' || view.reason === 'different_x_account') {
      throw new ScheduleError('ACCOUNT_NOT_READY', { reason: view.reason }, view);
    }
    throw new ScheduleError('REVISION_CONFLICT', { reason: 'action_not_allowed' }, view);
  }

  const { data, error } = await admin.rpc('claim_post_schedule_retry', {
    p_user_id: scope.userId,
    p_workspace_id: scope.workspaceId,
    p_project_id: scope.projectId,
    p_plan_id: request.planId,
    p_expected_plan_revision: request.expectedPlanRevision,
    p_action_id: request.actionId,
    p_remaining: request.action === 'retryRemaining',
    p_now: deps.now().toISOString(),
  });
  if (error) rethrowSql(error);
  if (data?.refused) throw new ScheduleError('STALE_PREVIEW', { reason: data.refused });
  const claim = data as { planId: string; targetId: string; replayed: boolean };
  if (!claim.replayed) {
    const [target, account, post] = await Promise.all([
      admin.from('post_targets').select('*').eq('id', claim.targetId).single(),
      admin.from('social_accounts').select('*').eq('id', before.plan.account_id).single(),
      admin.from('posts').select('id, workspace_id, status').eq('id', before.plan.post_id).single(),
    ]);
    if (target.error || account.error || post.error) {
      throw new Error('schedule retry reload failed');
    }
    const frozenAccount = account.data as unknown as SocialAccountRow;
    // Readiness is re-read here, immediately before the attempt, for the EXACT frozen
    // account - never a substitute.
    if (frozenAccount.disconnected_at !== null || frozenAccount.status === 'expired') {
      throw new ScheduleError('ACCOUNT_NOT_READY', { reason: 'reconnect_required' });
    }
    await runTarget(target.data as unknown as PostTargetRow, frozenAccount, post.data as unknown as PostRow);
    const resolved = await admin.rpc('resolve_post_status', { p_post_id: before.plan.post_id });
    if (resolved.error) throw new Error(`schedule retry resolve failed: ${resolved.error.message}`);
    logEvent('schedule', request.action === 'retry' ? 'retry' : 'retry_remaining', {
      planId: request.planId,
      postId: before.plan.post_id,
    });
  }
  return {
    plan: await projectPlan(scope, await loadPlanContext(scope, { planId: request.planId })),
    replayed: claim.replayed,
  };
}

/**
 * `checkStatus`: an owner-scoped reconciliation of PERSISTED evidence. It never issues an
 * external request, so a lost provider response can be inspected without any chance of a
 * duplicate publication.
 */
async function reconcileStatus(
  scope: ScheduleScope,
  request: Extract<PlanActionRequest, { action: 'checkStatus' }>,
  deps: ScheduleDeps,
): Promise<PlanResponse> {
  const admin = createAdminSupabase();
  // The replay identity binds operation and project, so one actionId can never be replayed
  // as a different operation or across projects (Finding 8).
  const digest = JSON.stringify({
    operation: request.action,
    projectId: scope.projectId,
    planId: request.planId,
    expectedPlanRevision: request.expectedPlanRevision,
  });

  // REPLAY FIRST: a lost response or a double click must return the FIRST attempt's
  // outcome. Checking eligibility first would reject the replay of a retry that already
  // succeeded (the plan is Published by then), which is exactly how a client that lost the
  // response would be pushed into a second attempt.
  const recordedBefore = await admin.from('post_schedule_actions').select('request_digest')
    .eq('user_id', scope.userId).eq('action_id', request.actionId).maybeSingle();
  if (recordedBefore.error) throw new Error(`schedule action read failed: ${recordedBefore.error.message}`);
  if (recordedBefore.data) {
    if (recordedBefore.data.request_digest !== digest) {
      throw new ScheduleError('REVISION_CONFLICT', { reason: 'action_payload_changed' });
    }
    return {
      plan: await projectPlan(scope, await loadPlanContext(scope, { planId: request.planId })),
      replayed: true,
    };
  }

  const before = await loadPlanContext(scope, { planId: request.planId });
  if (before.plan.plan_revision !== request.expectedPlanRevision) {
    throw new ScheduleError('REVISION_CONFLICT', undefined, await projectPlan(scope, before));
  }
  const view = await projectPlan(scope, before);

  const { data: recorded, error } = await admin.rpc('record_post_schedule_action', {
    p_user_id: scope.userId,
    p_action_id: request.actionId,
    p_operation: request.action,
    p_request_digest: digest,
    p_result: { planId: request.planId },
  });
  if (error) rethrowSql(error);
  // A replayed click returns the first attempt's outcome instead of running a second one.
  if (recorded !== true) {
    return { plan: await projectPlan(scope, await loadPlanContext(scope, { planId: request.planId })), replayed: true };
  }

  logEvent('schedule', 'check_status', {
    planId: request.planId,
    outcome: view.outcome,
    reason: view.reason,
  });
  void deps;
  return {
    plan: await projectPlan(scope, await loadPlanContext(scope, { planId: request.planId })),
    replayed: false,
  };
}

// ─── use published ────────────────────────────────────────────────────────────

/**
 * "Use" a published Post: one new conversation with the canonical `own_post` source pinned
 * (kind + ref + the pinned revision), idempotent by actionId. The source Post, its
 * revision and its own conversation are untouched, and no native reply is implied.
 */

