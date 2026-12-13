


/** Mirrors `SCHEDULE_ROUTES`. The only place a schedule path is named on the client. */
export const SCHEDULE_ROUTES = {
  /** GET read calendar; POST confirm / apply / reschedule an immutable preview. */
  schedule: '/api/posts/schedule',
  /** POST manual preview | auto proposal (shuffle) | reopen preview. */
  preview: '/api/posts/schedule/preview',
  /** POST cancel, checkStatus, retry, retryRemaining, saveWorking, applyWorking. */
  actions: '/api/posts/schedule/actions',
  /** GET owner/project NeedsAttention across dates, oldest first. */
  attention: '/api/posts/schedule/attention',
} as const;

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
] as const;
export type ScheduleErrorCode = (typeof SCHEDULE_ERROR_CODES)[number];

/** Signed minutes, local minus UTC (New York: -240 EDT, -300 EST). */
export type DstCandidate = { offsetMinutes: number; instantUtc: string };

/**
 * Accepted K publication intent. Amendment r9 (founder decision 2026-09-09): native QUOTE is out
 * of the product, not deferred - the value does not exist here, in SQL, in digests or in colours.
 * A native reply is never degraded to standalone.
 */
export type PublicationIntent =
  | { kind: 'standalone' }
  | { kind: 'reply'; targetPostId: string };

/** The CONCRETE resolved product-link choice - never an instruction for a model. */
export type LinkChoice =
  | { kind: 'none' }
  | { kind: 'reply'; url: string };

export type ScheduleAssetState = 'ready' | 'pending' | 'error';

/**
 * The durable identity of one stored image in publication order. This is EXACTLY S-1's strict
 * `orderedAssetSchema`, so it is what a request may carry and what a digest is computed over.
 */
export type OrderedAssetRef = {
  assetId: string;
  assetRevision: number;
  alt: string;
};

/**
 * The read projection: amendment r4 D adds `previewUrl` + `state`, minted owner-scoped server-side
 * through the existing `imageProjection` path. Amendment r8: both are TRANSIENT presentation
 * fields - never echoed in a digest or a request, and a changed `previewUrl` never means a stale
 * preview, because a short-lived signed URL refreshes on every read.
 */
export type OrderedAsset = OrderedAssetRef & {
  previewUrl: string | null;
  state: ScheduleAssetState;
};

/** The exact wall-clock the user typed plus the offset the SERVER resolved for it. */
export type InputLocal = {
  localDate: string;
  localTime: string;
  timeZone: string;
  selectedOffsetMinutes: number;
};

/** Server-derived auto constraints, frozen into the immutable preview. */
export type AutoConstraints = {
  localDates: readonly string[];
  windowStart: string;
  windowEnd: string;
  gapMinutes: number;
};

export const PREVIEW_KINDS = ['manual', 'auto', 'update', 'reschedule'] as const;
export type PreviewKind = (typeof PREVIEW_KINDS)[number];

export type Preview = {
  previewId: string;
  previewDigest: string;
  kind: PreviewKind;
  postId: string;
  expectedRevision: number;
  expectedPlanRevision?: number;
  accountId: string;
  content: string;
  orderedAssets: readonly OrderedAsset[];
  publicationIntent: PublicationIntent;
  linkChoice: LinkChoice;
  instantUtc: string;
  displayTimezone: string;
  inputLocal?: InputLocal;
  autoConstraints?: AutoConstraints;
  stale: boolean;
};

export const PLAN_STATUSES = ['Draft', 'Scheduled', 'Publishing', 'Published', 'NeedsAttention'] as const;
export type PlanStatus = (typeof PLAN_STATUSES)[number];

export type PlanOutcome = 'known' | 'unknown';
export type PlanRetryability = 'none' | 'safePreDispatch' | 'safeRemaining' | 'reconcileOnly';
export type PlanReason =
  | 'missed_time'
  | 'delivery_failed'
  | 'native_quota_exhausted'
  | 'account_not_ready'
  | 'account_identity_unproven'
  | 'different_x_account'
  | 'media_permission_required'
  | 'outcome_unknown'
  | 'partial'
  | 'none';

export const PLAN_ACTIONS = [
  'editWorking',
  'cancel',
  'apply',
  'reschedule',
  /**
   * Amendment r10: a DISTINCT authoritative action, never an alias of `retry`. S-1 derives it for
   * an unclaimed scheduled plan and for NeedsAttention reason=missed_time, and never for
   * unknown/publishing/partial/published - so an immediate send always has server authority.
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
 * The authoritative projection of one plan. `content`/`orderedAssets`/`publicationIntent`/
 * `linkChoice` are the APPROVED (frozen) values - a working edit moves `workingRevision` and
 * `workingContent` only and never rewrites them.
 */
export type PlanView = {
  planId: string;
  planRevision: number;
  postId: string;
  approvedRevision: number;
  /** The unconfirmed working revision, when one exists (G-S7). */
  workingRevision: number | null;
  accountId: string;
  recoveryAccountId: string | null;
  content: string;
  orderedAssets: readonly OrderedAsset[];
  publicationIntent: PublicationIntent;
  linkChoice: LinkChoice;
  instantUtc: string;
  displayTimezone: string;
  status: PlanStatus;
  outcome: PlanOutcome;
  retryability: PlanRetryability;
  reason: PlanReason;
  allowedActions: readonly PlanAction[];
  previewDigest: string;
  /** Present only with `openExternal`: the known permalink or the account profile. */
  externalUrl: string | null;
  /** The working text a conflicting Apply preserved; never sent without a new Apply. */
  workingContent: string | null;
};

/**
 * The single error envelope. `details.reason` carries a structured machine reason for an
 * `ACCOUNT_NOT_READY` refusal; the card renders honest generic copy for it and never prints the
 * raw key or provider internals. Amendment r9 removed the quote-capability reason entirely.
 */
export type ScheduleErrorResult = {
  code: ScheduleErrorCode;
  postId?: string;
  currentPlan?: PlanView;
  details?: { candidates?: readonly DstCandidate[]; reason?: string; [key: string]: unknown };
};

export type ReadCalendarQuery = {
  projectId: string;
  fromUtc: string;
  toUtc: string;
  accountId?: string;
};

/** `manual` NEVER sends a ready-made `instantUtc`: the server resolves the wall time. */
export type ManualPreviewRequest = {
  mode: 'manual';
  projectId: string;
  postId: string;
  expectedRevision: number;
  accountId: string;
  localDate: string;
  localTime: string;
  timeZone: string;
  selectedOffsetMinutes?: number;
  expectedPlanRevision?: number;
};

/**
 * Auto proposal / explicit Shuffle. The window and the 30-minute gap are SERVER-derived, so the
 * client cannot widen auto to another day or lower the gap. Repeating `actionId` returns the same
 * preview.
 */
export type AutoPreviewRequest = {
  mode: 'auto';
  projectId: string;
  postId: string;
  expectedRevision: number;
  accountId: string;
  displayTimezone: string;
  actionId: string;
  replacePreviewId?: string;
  expectedPlanRevision?: number;
};

/** Reopen: the SAME owner-scoped preview with a `stale` flag - never a new slot. */
export type ReopenPreviewRequest = {
  mode: 'reopen';
  projectId: string;
  previewId: string;
  /** Display-only zone switch; the approved instant never moves. */
  displayTimezone?: string;
};

export type SchedulePreviewRequest = ManualPreviewRequest | AutoPreviewRequest | ReopenPreviewRequest;

/** Confirm / Apply / Reschedule. Content, URL and asset bytes are never resent. */
export type ConfirmScheduleRequest = {
  projectId: string;
  previewId: string;
  previewDigest: string;
  actionId: string;
  expectedPlanRevision?: number;
};

type PlanActionBase = {
  projectId: string;
  planId: string;
  expectedPlanRevision: number;
  actionId: string;
};



export type PlanActionRequest =
  | ({ action: 'cancel' } & PlanActionBase)
  | ({ action: 'publishNow' } & PlanActionBase)
  | ({ action: 'checkStatus' } & PlanActionBase)
  | ({ action: 'retry' } & PlanActionBase)
  | ({ action: 'retryRemaining' } & PlanActionBase)
  | ({
    action: 'recoverAccount';
    expectedAccountId: string;
    replacementAccountId: string;
  } & PlanActionBase)
  | ({
    action: 'saveWorking';
    content: string;
    orderedAssets: readonly OrderedAssetRef[];
    publicationIntent: PublicationIntent;
    linkChoice: LinkChoice;
  } & PlanActionBase)
  | ({ action: 'applyWorking'; expectedPostRevision: number } & PlanActionBase);

export type PlanActionName = PlanActionRequest['action'];

export type ReadAttentionQuery = {
  projectId: string;
  accountId?: string;
  cursor?: string;
  limit?: number;
};

export type CalendarResponse = { items: readonly PlanView[] };
export type AttentionResponse = { items: readonly PlanView[]; nextCursor: string | null };
export type PreviewResponse = { preview: Preview };
export type PlanResponse = { plan: PlanView; replayed: boolean };
