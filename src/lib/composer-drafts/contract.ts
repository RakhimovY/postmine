


import { z } from 'zod';


export const COMPOSER_PHOTO_LIMIT = 4;
export const COMPOSER_POLL_OPTIONS = { min: 2, max: 4 } as const;
export const COMPOSER_POLL_OPTION_CHARS = { min: 1, max: 25 } as const;
export const COMPOSER_POLL_MINUTES = { min: 5, max: 10_080 } as const;
export const COMPOSER_LIST_PAGE = 20;

export const COMPOSER_TABS = ['drafts', 'scheduled', 'sent', 'failed'] as const;
export type ComposerTab = (typeof COMPOSER_TABS)[number];

export const composerGifSchema = z.object({
  provider: z.literal('klipy'),
  id: z.string().min(1),
  url: z.string().min(1),
  previewUrl: z.string().min(1),
  width: z.number().int().positive(),
  height: z.number().int().positive(),
}).strict();
export type ComposerGif = z.infer<typeof composerGifSchema>;

/** Shape only; the 2..4 options, 1..25 characters and 5..10080 minutes are named 400s. */
export const composerPollSchema = z.object({
  options: z.array(z.string()),
  durationMinutes: z.number().int(),
}).strict();
export type ComposerPoll = z.infer<typeof composerPollSchema>;

export const composerPhotoSchema = z.object({
  assetId: z.string().uuid(),
  alt: z.string().default(''),
}).strict();

export const composerPartSchema = z.object({
  id: z.string().uuid(),
  text: z.string(),
  photos: z.array(composerPhotoSchema).default([]),
  gif: composerGifSchema.nullable().default(null),
  poll: composerPollSchema.nullable().default(null),
  disclosures: z.object({
    paidPartnership: z.boolean(),
    madeWithAi: z.boolean(),
  }).strict().default({ paidPartnership: false, madeWithAi: false }),
}).strict();
export type ComposerPart = {
  id: string;
  text: string;
  photos: { assetId: string; alt: string }[];
  gif: ComposerGif | null;
  poll: ComposerPoll | null;
  disclosures: { paidPartnership: boolean; madeWithAi: boolean };
};

export const composerThreadOptionsSchema = z.object({
  autoNumber: z.boolean(),
  finisher: z.boolean(),
}).strict();
export type ComposerThreadOptions = z.infer<typeof composerThreadOptionsSchema>;
export const DEFAULT_THREAD_OPTIONS: ComposerThreadOptions = { autoNumber: false, finisher: false };

export type ComposerEntryStatus = 'draft' | 'scheduled' | 'publishing' | 'sent' | 'failed';
/** The latest stored X counters of a sent entry's post (x_post_metric_snapshots). A counter the provider did not give is null. */
export type ComposerEntryMetrics = {
  views: number | null;
  likes: number | null;
  replies: number | null;
  reposts: number | null;
  quotes: number | null;
  bookmarks: number | null;
  observedAt: string;
};

export type ComposerEntry = {
  id: string;
  revision: number;
  status: ComposerEntryStatus;
  title: string;
  scratchpad: string;
  parts: ComposerPart[];
  threadOptions: ComposerThreadOptions;
  /** UTC ISO. */
  scheduledAt: string | null;
  /** e.g. "08:57 AM - Sep 30 (Wed)" in the plan's display timezone. */
  scheduledLabel: string | null;
  /** Explicit frozen Queue link only; legacy automatic plans are unlinked. */
  queueSlot: boolean;
  sentAt: string | null;
  permalink: string | null;
   
  simulated: boolean;
  error: string | null;
  /** Server denial identity; display wording continues through the existing error channel. */
  errorCode?: 'native_quota_exhausted' | null;
  /** Sent entries only: the stored metrics of the posted X post, or null when no snapshot exists. Absent on other statuses. */
  metrics?: ComposerEntryMetrics | null;
  createdAt: string;
  updatedAt: string;
};

export type ComposerListResponse = {
  entries: ComposerEntry[];
  counts: { drafts: number; scheduled: number; sent: number; failed: number };
  nextCursor: string | null;
};

// ─── requests ─────────────────────────────────────────────────────────────────

export const createEntryRequestSchema = z.object({
  forPublish: z.boolean().optional(),
  parts: z.array(composerPartSchema).min(1),
  title: z.string().optional(),
  scratchpad: z.string().optional(),
  threadOptions: composerThreadOptionsSchema.optional(),
  /** Opaque Home origin on the first genuine CREATE only; SQL verifies its provenance. */
  homeDraftRefId: z.string().uuid().optional(),
  /** Only the Studio Draft action binds a card. Edit, Schedule and Post omit it. */
  studioPostId: z.string().uuid().optional(),
}).strict().refine(({ homeDraftRefId, studioPostId }) => !(homeDraftRefId && studioPostId));
export type CreateEntryRequest = z.infer<typeof createEntryRequestSchema>;

export const updateEntryRequestSchema = z.object({
  expectedRevision: z.number().int().nonnegative(),
  parts: z.array(composerPartSchema).min(1).optional(),
  title: z.string().optional(),
  scratchpad: z.string().optional(),
  threadOptions: composerThreadOptionsSchema.optional(),
}).strict();
export type UpdateEntryRequest = z.infer<typeof updateEntryRequestSchema>;

const localDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const localTime = z.string().regex(/^\d{2}:\d{2}$/);

/** The client NEVER supplies a UTC instant: `at` is a wall clock the server resolves. */
export const scheduleTargetSchema = z.discriminatedUnion('mode', [
  z.object({ mode: z.literal('next'), displayTimezone: z.string().min(1) }).strict(),
  z.object({
    mode: z.literal('at'),
    localDate,
    localTime,
    timeZone: z.string().min(1),
    selectedOffsetMinutes: z.number().int().optional(),
  }).strict(),
]);
export type ScheduleTarget = z.infer<typeof scheduleTargetSchema>;

export const confirmRequestSchema = z.object({ previewId: z.string().uuid() }).strict();

export const rescheduleRequestSchema = z.discriminatedUnion('mode', [
  z.object({ ids: z.array(z.string().uuid()).min(1), mode: z.literal('next'), displayTimezone: z.string().min(1) }).strict(),
  z.object({
    ids: z.array(z.string().uuid()).min(1),
    mode: z.literal('at'),
    localDate,
    localTime,
    timeZone: z.string().min(1),
    selectedOffsetMinutes: z.number().int().optional(),
  }).strict(),
]);
export type RescheduleRequest = z.infer<typeof rescheduleRequestSchema>;

// ─── responses ────────────────────────────────────────────────────────────────

export type NextSlotResponse = { at: string; label: string };
export type SchedulePreviewResponse = { previewId: string; at: string; label: string; blockers: string[] };

export type PublishPreviewResponse = {
  previewId: string;
  parts: { text: string; weightedLength: number; photos: number; gif: boolean; poll: boolean }[];
  blockers: string[];
};

/** Every named refusal of the composer entry API, in English, never free text. */
export const COMPOSER_ERROR_CODES = [
  'invalid_body',
  'photos_with_gif',
  'photos_with_poll',
  'gif_with_poll',
  'too_many_photos',
  'too_many_gifs',
  'poll_options_count',
  'poll_option_length',
  'poll_duration',
  'gif_host',
  'duplicate_part_id',
  'duplicate_photo',
  'blocked',
  'invalid_time',
  'not_found',
  'stale_revision',
  'not_editable',
  'not_schedulable',
  'not_publishable',
  'dst_ambiguous',
  'dst_gap',
  'slot_conflict',
  'no_free_slot',
  'stale_preview',
  'account_not_ready',
  'asset_not_ready',
  'not_connected',
  'token_expired',
  'image_not_ready',
  'project_url_missing',
  'publish_in_progress',
  'x_send_disabled',
  'x_delete_failed',
  'x_reconnect_required',
] as const;
export type ComposerErrorCode = (typeof COMPOSER_ERROR_CODES)[number];
