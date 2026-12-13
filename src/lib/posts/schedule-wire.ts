


import { z } from 'zod';

import { batchConfirmInputSchema, batchPreviewInputSchema } from '@/lib/composer/batch-contract';

// ─── constants ────────────────────────────────────────────────────────────────

/** Auto ("Pick a time") minimum distance between two publications of ONE account. */
export const SCHEDULE_AUTO_GAP_MINUTES = 30;

/**
 * G-S6: the maximum automatic lateness. 0..15 minutes inclusive still dispatches;
 * later than that, with no external attempt, the plan becomes NeedsAttention with
 * reason `missed_time` and only an explicit user action can publish it.
 */
export const SCHEDULE_LATE_DISPATCH_LIMIT_MINUTES = 15;



export const SCHEDULE_AUTO_SEARCH_DAYS = 14;

/** Physical mapping of the logical wire table. S-2 wires to exactly these paths. */
export const SCHEDULE_ROUTES = {
  /** GET  read calendar; POST confirm / apply / reschedule an immutable preview. */
  schedule: '/api/posts/schedule',
  /** POST manual preview | auto proposal (shuffle) | reopen preview. */
  preview: '/api/posts/schedule/preview',
  /** POST every plan-scoped action, including explicit same-identity account recovery. */
  actions: '/api/posts/schedule/actions',
  /** GET  owner/project NeedsAttention across dates, oldest first. */
  attention: '/api/posts/schedule/attention',
  /** POST "Use" a published Post: new conversation with the own-post source ref. */
  reuse: '/api/posts/reuse',
} as const;

// ─── error vocabulary (single, closed set) ────────────────────────────────────

export const SCHEDULE_ERROR_CODES = [
  'NOT_FOUND',
  'STALE_PREVIEW',
  'REVISION_CONFLICT',
  'SLOT_CONFLICT',
  'INVALID_TIME',
  'DST_CHOICE_REQUIRED',
  'ASSET_NOT_READY',
  'ACCOUNT_NOT_READY',
  'NO_FIT',
  'CLAIMED',
  'OUTCOME_UNKNOWN',
  'X_SEND_DISABLED',
  'REPLY_NOT_SCHEDULABLE',
] as const;
export type ScheduleErrorCode = (typeof SCHEDULE_ERROR_CODES)[number];

/** One ambiguous-local-time candidate: signed UTC offset + the exact instant it means. */
export const dstCandidateSchema = z.object({
  /** Signed minutes, local minus UTC (New York: -240 EDT, -300 EST). */
  offsetMinutes: z.number().int(),
  instantUtc: z.string(),
}).strict();
export type DstCandidate = z.infer<typeof dstCandidateSchema>;

// ─── value objects ────────────────────────────────────────────────────────────

/**
 * Accepted K publication intent. Native QUOTE is out of scope (founder decision r9): the
 * value does not exist, so nothing can be refused, degraded or half-supported. A native
 * reply is never degraded to a standalone. Calendar kinds are Post / Thread / Reply.
 */
export const publicationIntentSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('standalone') }).strict(),
  z.object({ kind: z.literal('reply'), targetPostId: z.string().regex(/^\d{1,30}$/), targetKind: z.enum(['inbox', 'own_post']).optional() }).strict(),
]);
export type PublicationIntent = z.infer<typeof publicationIntentSchema>;

/** The CONCRETE resolved product-link choice - never an instruction for a model. */
export const linkChoiceSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('none') }).strict(),
  z.object({ kind: z.literal('reply'), url: z.string().min(1).max(2_048) }).strict(),
]);
export type LinkChoice = z.infer<typeof linkChoiceSchema>;

/**
 * One durable stored image reference as a CLIENT may send it (working edit). The
 * client never supplies a URL or a state: both are server-derived projections.
 */
export const orderedAssetInputSchema = z.object({
  assetId: z.string().uuid(),
  assetRevision: z.number().int().nonnegative(),
  alt: z.string(),
}).strict();
export type OrderedAssetInput = z.infer<typeof orderedAssetInputSchema>;

/**
 * One durable stored image in publication order, as the SERVER projects it (r4 D).
 * `previewUrl` is a short-lived owner-scoped signed URL minted through the existing
 * `imageProjection` path and refreshed by the next read; it is never a public bucket
 * URL and never a client-guessed storage path. `null` is legitimate (the card renders
 * the existing honest unavailable tile).
 */
export const orderedAssetSchema = orderedAssetInputSchema.extend({
  previewUrl: z.string().nullable(),
  state: z.enum(['ready', 'pending', 'error']),
}).strict();
export type OrderedAsset = z.infer<typeof orderedAssetSchema>;

/** The exact wall-clock the user typed plus the offset the SERVER resolved for it. */
export const inputLocalSchema = z.object({
  localDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  localTime: z.string().regex(/^\d{2}:\d{2}$/),
  timeZone: z.string().min(1),
  selectedOffsetMinutes: z.number().int(),
}).strict();
export type InputLocal = z.infer<typeof inputLocalSchema>;

/** Server-derived auto constraints, frozen into the immutable preview. */
export const autoConstraintsSchema = z.object({
  localDates: z.array(z.string().regex(/^\d{4}-\d{2}-\d{2}$/)).min(1),
  windowStart: z.string(),
  windowEnd: z.string(),
  gapMinutes: z.number().int().positive(),
  queueSlot: z.object({
    scheduleRevision: z.number().int().positive(),
    slotLocal: z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/),
    timeZone: z.string().min(1),
  }).strict().optional(),
}).strict();
export type AutoConstraints = z.infer<typeof autoConstraintsSchema>;

// ─── Preview ──────────────────────────────────────────────────────────────────

export const PREVIEW_KINDS = ['manual', 'auto', 'update', 'reschedule'] as const;
export type PreviewKind = (typeof PREVIEW_KINDS)[number];

export const previewSchema = z.object({
  previewId: z.string().uuid(),
  /** Digest over every meaningful field except `stale`; confirm must echo it. */
  previewDigest: z.string(),
  kind: z.enum(PREVIEW_KINDS),
  postId: z.string().uuid(),
  expectedRevision: z.number().int().nonnegative(),
  expectedPlanRevision: z.number().int().positive().optional(),
  accountId: z.string().uuid(),
  content: z.string(),
  orderedAssets: z.array(orderedAssetSchema),
  publicationIntent: publicationIntentSchema,
  linkChoice: linkChoiceSchema,
  instantUtc: z.string(),
  displayTimezone: z.string().min(1),
  inputLocal: inputLocalSchema.optional(),
  autoConstraints: autoConstraintsSchema.optional(),
  stale: z.boolean(),
}).strict();
export type Preview = z.infer<typeof previewSchema>;

// ─── PlanView ─────────────────────────────────────────────────────────────────

export const PLAN_STATUSES = ['Draft', 'Scheduled', 'Publishing', 'Published', 'NeedsAttention'] as const;
export type PlanStatus = (typeof PLAN_STATUSES)[number];

export const PLAN_OUTCOMES = ['known', 'unknown'] as const;
export type PlanOutcome = (typeof PLAN_OUTCOMES)[number];

export const PLAN_RETRYABILITIES = ['none', 'safePreDispatch', 'safeRemaining', 'reconcileOnly'] as const;
export type PlanRetryability = (typeof PLAN_RETRYABILITIES)[number];

export const PLAN_REASONS = [
  'missed_time',
  'delivery_failed',
  'native_quota_exhausted',
  'account_not_ready',
  'account_identity_unproven',
  'different_x_account',
  'media_permission_required',
  'outcome_unknown',
  'partial',
  'none',
] as const;
export type PlanReason = (typeof PLAN_REASONS)[number];

export const PLAN_ACTIONS = [
  'editWorking',
  'cancel',
  'apply',
  'reschedule',
  /**
   * r10: explicit user consent to dispatch THIS approved plan immediately. Distinct from
   * `retry`, which asserts the previous attempt provably did not send. Server-derived for
   * an unclaimed Scheduled plan and for NeedsAttention/`missed_time` only - never while
   * the outcome is unknown, while Publishing, for a partial send, or for Published.
   */
  'publishNow',
  'retry',
  'retryRemaining',
  'checkStatus',
  'reconnect',
  'recoverAccount',
  'openExternal',
  'use',
] as const;
export type PlanAction = (typeof PLAN_ACTIONS)[number];

/**
 * The authoritative projection of one plan. `content`/`orderedAssets`/
 * `publicationIntent`/`linkChoice` are the APPROVED (frozen) values - a working
 * edit moves `workingRevision` only and never rewrites them.
 */
export const planViewSchema = z.object({
  planId: z.string().uuid(),
  planRevision: z.number().int().positive(),
  postId: z.string().uuid(),
  approvedRevision: z.number().int().nonnegative(),
  /** The unconfirmed working revision, when one exists (G-S7). */
  workingRevision: z.number().int().nonnegative().nullable(),
  accountId: z.string().uuid(),
  /** Live same-external-identity row eligible for an explicit account recovery. */
  recoveryAccountId: z.string().uuid().nullable(),
  content: z.string(),
  orderedAssets: z.array(orderedAssetSchema),
  publicationIntent: publicationIntentSchema,
  linkChoice: linkChoiceSchema,
  instantUtc: z.string(),
  displayTimezone: z.string().min(1),
  status: z.enum(PLAN_STATUSES),
  outcome: z.enum(PLAN_OUTCOMES),
  retryability: z.enum(PLAN_RETRYABILITIES),
  reason: z.enum(PLAN_REASONS),
  allowedActions: z.array(z.enum(PLAN_ACTIONS)),
  previewDigest: z.string(),
  /** Present only with `openExternal`: the known permalink or the account profile. */
  externalUrl: z.string().nullable(),
  /** The working text a conflicting Apply preserved; never sent without a new Apply. */
  workingContent: z.string().nullable(),
}).strict();
export type PlanView = z.infer<typeof planViewSchema>;

/** The single error envelope of every schedule operation. */
export type ScheduleErrorResult = {
  code: ScheduleErrorCode;
  postId?: string;
  currentPlan?: PlanView;
  details?: { candidates?: DstCandidate[]; [key: string]: unknown };
};

// ─── requests ─────────────────────────────────────────────────────────────────

/** GET /api/posts/schedule - half-open UTC range, owner/project scoped. */
export const readCalendarQuerySchema = z.object({
  projectId: z.string().uuid(),
  fromUtc: z.string().min(1),
  toUtc: z.string().min(1),
  accountId: z.string().uuid().optional(),
}).strict();
export type ReadCalendarQuery = z.infer<typeof readCalendarQuerySchema>;

/**
 * POST /api/posts/schedule/preview - one discriminated body for the three preview
 * operations. `manual` NEVER accepts a ready-made `instantUtc`: the server resolves
 * the wall time itself, so DST is decided in exactly one place.
 */
export const manualPreviewRequestSchema = z.object({
  mode: z.literal('manual'),
  projectId: z.string().uuid(),
  postId: z.string().uuid(),
  expectedRevision: z.number().int().nonnegative(),
  accountId: z.string().uuid(),
  localDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  localTime: z.string().regex(/^\d{2}:\d{2}$/),
  timeZone: z.string().min(1),
  selectedOffsetMinutes: z.number().int().optional(),
  expectedPlanRevision: z.number().int().positive().optional(),
}).strict();
export type ManualPreviewRequest = z.infer<typeof manualPreviewRequestSchema>;

/**
 * Auto proposal / explicit Shuffle. `displayTimezone` selects the local day; the
 * window and the 30-minute gap are SERVER-derived, so a client cannot widen auto
 * to another day or lower the gap. Repeating `actionId` returns the same preview.
 */
export const autoPreviewRequestSchema = z.object({
  mode: z.literal('auto'),
  projectId: z.string().uuid(),
  postId: z.string().uuid(),
  expectedRevision: z.number().int().nonnegative(),
  accountId: z.string().uuid(),
  displayTimezone: z.string().min(1),
  actionId: z.string().uuid(),
  replacePreviewId: z.string().uuid().optional(),
  expectedPlanRevision: z.number().int().positive().optional(),
}).strict();
export type AutoPreviewRequest = z.infer<typeof autoPreviewRequestSchema>;

/** Reopen: the SAME owner-scoped preview, with a `stale` flag - never a new slot. */
export const reopenPreviewRequestSchema = z.object({
  mode: z.literal('reopen'),
  projectId: z.string().uuid(),
  previewId: z.string().uuid(),
  /** Display-only zone switch; the approved instant never moves. */
  displayTimezone: z.string().min(1).optional(),
}).strict();
export type ReopenPreviewRequest = z.infer<typeof reopenPreviewRequestSchema>;

export const schedulePreviewRequestSchema = z.discriminatedUnion('mode', [
  manualPreviewRequestSchema,
  autoPreviewRequestSchema,
  reopenPreviewRequestSchema,
]);
export type SchedulePreviewRequest = z.infer<typeof schedulePreviewRequestSchema>;

/**
 * POST /api/posts/schedule - Confirm / Apply / Reschedule. The server takes its own
 * snapshot from the immutable preview; content/URL/asset bytes are never resent.
 */
export const confirmScheduleRequestSchema = z.object({
  projectId: z.string().uuid(),
  previewId: z.string().uuid(),
  previewDigest: z.string().min(1),
  actionId: z.string().uuid(),
  expectedPlanRevision: z.number().int().positive().optional(),
}).strict();
export type ConfirmScheduleRequest = z.infer<typeof confirmScheduleRequestSchema>;

const planActionBase = {
  projectId: z.string().uuid(),
  planId: z.string().uuid(),
  expectedPlanRevision: z.number().int().positive(),
  actionId: z.string().uuid(),
};



export const planActionRequestSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('cancel'), ...planActionBase }).strict(),
  z.object({ action: z.literal('checkStatus'), ...planActionBase }).strict(),
  z.object({ action: z.literal('publishNow'), ...planActionBase }).strict(),
  z.object({ action: z.literal('retry'), ...planActionBase }).strict(),
  z.object({ action: z.literal('retryRemaining'), ...planActionBase }).strict(),
  z.object({
    action: z.literal('recoverAccount'),
    ...planActionBase,
    expectedAccountId: z.string().uuid(),
    replacementAccountId: z.string().uuid(),
  }).strict(),
  z.object({
    action: z.literal('saveWorking'),
    ...planActionBase,
    content: z.string().min(1).max(25_000),
    orderedAssets: z.array(orderedAssetInputSchema).max(4),
    publicationIntent: publicationIntentSchema,
    linkChoice: linkChoiceSchema,
  }).strict(),
  z.object({
    action: z.literal('applyWorking'),
    ...planActionBase,
    expectedPostRevision: z.number().int().nonnegative(),
  }).strict(),
]);
export type PlanActionRequest = z.infer<typeof planActionRequestSchema>;
export type PlanActionName = PlanActionRequest['action'];

/** GET /api/posts/schedule/attention - oldest first, cursor pagination, all dates. */
export const readAttentionQuerySchema = z.object({
  projectId: z.string().uuid(),
  accountId: z.string().uuid().optional(),
  cursor: z.string().min(1).optional(),
  limit: z.coerce.number().int().min(1).max(50).default(50),
}).strict();
export type ReadAttentionQuery = z.infer<typeof readAttentionQuerySchema>;

/** POST /api/posts/reuse - "Use" a published Post in a NEW conversation. */
export const usePublishedRequestSchema = z.object({
  projectId: z.string().uuid(),
  postId: z.string().uuid(),
  sourceRevision: z.number().int().nonnegative(),
  actionId: z.string().uuid(),
}).strict();
export type UsePublishedRequest = z.infer<typeof usePublishedRequestSchema>;



export const batchPreviewRequestSchema = z.object({
  projectId: z.string().uuid(),
  mode: z.literal('preview'),
  input: batchPreviewInputSchema,
}).strict();


export const batchConfirmRequestSchema = z.object({
  projectId: z.string().uuid(),
  mode: z.literal('confirm'),
  input: batchConfirmInputSchema,
}).strict();


/** One body per request, discriminated exactly like the single-post preview modes. */
export const batchScheduleRequestSchema = z.discriminatedUnion('mode', [
  batchPreviewRequestSchema,
  batchConfirmRequestSchema,
]);


// ─── responses ────────────────────────────────────────────────────────────────

export type CalendarResponse = { items: PlanView[] };
export type AttentionResponse = { items: PlanView[]; nextCursor: string | null };
export type PreviewResponse = { preview: Preview };
export type PlanResponse = { plan: PlanView; replayed: boolean };
export type UsePublishedResponse = { conversationId: string; replayed: boolean };

 

/**
 * The only input the pure planner receives. `authorizedBookedInstants` is already
 * owner+account scoped by S-1: the planner never reads the database and never sees
 * another account's or another owner's rows.
 */
export type SlotPlannerInput = {
  nowUtc: string;
  localDates: string[];
  windowStart: string;
  windowEnd: string;
  gapMinutes: number;
  timezone: string;
  authorizedBookedInstants: string[];
  randomSeed: number;
};

export type SlotPlannerResult = { instantUtc: string } | { code: 'NO_FIT' };

/** `planSlot` in `src/lib/posts/schedule-plan.ts` (S-3 owns the implementation). */
export type SlotPlanner = (input: SlotPlannerInput) => SlotPlannerResult;
