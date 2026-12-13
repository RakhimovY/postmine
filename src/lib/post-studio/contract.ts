 
import { z } from 'zod';
import { timeZoneHintSchema } from '@/lib/home/contract';

export const STUDIO_ABOUT = ['profile', 'product', 'topic', 'authors'] as const;
export const STUDIO_SHAPES = ['liked', 'popular', 'free'] as const;
export const STUDIO_POST_STATUSES = ['new', 'used', 'drafted', 'scheduled', 'posted', 'dismissed'] as const;
/** The client PATCHes only these; `new` is never a target. */
export const STUDIO_TARGET_STATUSES = ['used', 'drafted', 'scheduled', 'posted', 'dismissed'] as const;
export const STUDIO_RUN_STATUSES = ['running', 'done', 'failed'] as const;
export const STUDIO_SCHEDULES = ['onDemand', 'daily', 'weekly'] as const;
/** API weekday string; the DB stores the index (mon = 0). */
export const STUDIO_WEEKDAYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'] as const;
/** An Authors writer's author: `pending` until a run reads the author; `unavailable` = the read failed (suspended, private). */
export const STUDIO_AUTHOR_STATUSES = ['ok', 'unavailable', 'no_views', 'pending'] as const;
/** Why an author gave no banger in a run (the run's authorSkips). */
export const STUDIO_AUTHOR_SKIPS = ['unavailable', 'no_views', 'no_banger', 'read_failed'] as const;
export const STUDIO_DAILY_STATES = ['preparing', 'ready', 'waiting', 'failed'] as const;
export const STUDIO_DAILY_REASONS = ['onboarding_incomplete', 'about_missing', 'voice_pending', 'generation_failed',
  'attempts_exhausted'] as const;

export const studioAboutSchema = z.enum(STUDIO_ABOUT);
export const studioShapeSchema = z.enum(STUDIO_SHAPES);
export const studioPostStatusSchema = z.enum(STUDIO_POST_STATUSES);
export const studioTargetStatusSchema = z.enum(STUDIO_TARGET_STATUSES);
export const studioRunStatusSchema = z.enum(STUDIO_RUN_STATUSES);
export const studioScheduleSchema = z.enum(STUDIO_SCHEDULES);
export const studioWeekdaySchema = z.enum(STUDIO_WEEKDAYS);
export const studioDailyReasonSchema = z.enum(STUDIO_DAILY_REASONS);
export const studioAuthorStatusSchema = z.enum(STUDIO_AUTHOR_STATUSES);
export const studioAuthorSkipSchema = z.enum(STUDIO_AUTHOR_SKIPS);
const isoDateSchema = z.iso.date();
const instantSchema = z.iso.datetime({ offset: true });
const uuidSchema = z.uuid();
const timeSchema = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);
const postsPerRunSchema = z.union([z.literal(3), z.literal(6), z.literal(9)]);
const limitSchema = z.coerce.number().int().min(1).max(100).default(20);

// Posts: GET posts?view=&status=&status=&limit=&cursor=; PATCH posts/:id
export const postsListQuerySchema = z.object({
  view: z.enum(['review', 'history']).default('review'),
  status: z.array(studioPostStatusSchema).default([]),
  limit: limitSchema,
  cursor: z.string().min(1).optional(),
  timeZoneHint: timeZoneHintSchema.optional(),
});
export const postPatchSchema = z.object({ status: studioTargetStatusSchema }).strict();

/** The live writer a post points at (deleted writers stay readable on their posts). */
export const studioPostWriterSchema = z.object({
  id: uuidSchema, name: z.string(), icon: z.string(), color: z.string(), about: studioAboutSchema,
  shape: studioShapeSchema, deleted: z.boolean(),
});
export const studioPostSchema = z.object({
  id: uuidSchema,
  status: studioPostStatusSchema,
  text: z.string(),
  /** Effective values: a writer post reads them live from its writer; a Daily post stores them. */
  about: studioAboutSchema.nullable(),
  aboutLabel: z.string().nullable(),
  shape: studioShapeSchema.nullable(),
  writer: studioPostWriterSchema.nullable(),
  /** Authors writer posts: the source X post and its author's handle (null when unknown, e.g. the author was removed). */
  source: z.object({ handle: z.string(), postId: z.string() }).nullable(),
   
  imageAssetIds: z.array(uuidSchema).max(4),
  runId: uuidSchema,
  localDay: isoDateSchema,
  createdAt: instantSchema,
  statusAt: instantSchema,
});
export const postsListResponseSchema = z.object({
  today: isoDateSchema,
  items: z.array(studioPostSchema),
  next: z.string().nullable(),
});

// Runs: GET runs?status=&limit=&cursor=; GET runs/:id
export const runsListQuerySchema = z.object({
  status: z.array(studioRunStatusSchema).default([]),
  limit: limitSchema,
  cursor: z.string().min(1).optional(),
  timeZoneHint: timeZoneHintSchema.optional(),
});
export const studioRunSchema = z.object({
  id: uuidSchema,
  writerId: uuidSchema.nullable(),
  /** The writer's name, deleted writers included; null for a Daily run. */
  writerName: z.string().nullable(),
  kind: z.enum(['daily', 'writer']),
  status: studioRunStatusSchema,
  postsTarget: z.number().int().nonnegative(),
  postsDone: z.number().int().nonnegative(),
  credits: z.number().int().nonnegative(),
  free: z.boolean(),
  errorCode: z.string().nullable(),
  /** Authors runs: the authors that gave no post in this run, and why. */
  authorSkips: z.array(z.object({ userId: z.string(), handle: z.string(), why: studioAuthorSkipSchema })),
  startedAt: instantSchema,
  finishedAt: instantSchema.nullable(),
});
export const runsListResponseSchema = z.object({ today: isoDateSchema, items: z.array(studioRunSchema), next: z.string().nullable() });
export const runResponseSchema = z.object({ run: studioRunSchema });

// Writers: GET/POST writers; PATCH/DELETE writers/:id; POST writers/:id/run
/** An author as the picker sends it: the X user id is the key (handles change). Status and checkedAt are server-owned. */
export const authorInputSchema = z.object({
  userId: z.string().regex(/^\d{1,20}$/),
  handle: z.string().trim().min(1).max(50),
  name: z.string().trim().max(100),
  avatar: z.string().max(2048).nullable(),
});
export const studioAuthorSchema = authorInputSchema.extend({
  status: studioAuthorStatusSchema,
  checkedAt: instantSchema.nullable(),
});
export const writerFields = z.object({
  name: z.string().trim().min(1).max(60),
  icon: z.string().min(1).max(40),
  color: z.string().min(1).max(40),
  about: studioAboutSchema,
  topic: z.string().trim().min(50).max(2000).nullable(),
  shape: studioShapeSchema,
  keywords: z.array(z.string().trim().min(1).max(60)).max(5),
  postsPerRun: postsPerRunSchema,
  schedule: studioScheduleSchema,
  weekday: studioWeekdaySchema.nullable(),
  time: timeSchema,
  timeZone: timeZoneHintSchema,
  active: z.boolean(),
  /** Authors writers only: 1-5, distinct X user ids. */
  authors: z.array(authorInputSchema).min(1).max(5).nullable().optional(),
});
export const writerInputSchema = writerFields.superRefine((writer, ctx) => {
  if ((writer.about === 'topic') !== (writer.topic !== null)) {
    ctx.addIssue({ code: 'custom', path: ['topic'], message: 'topic is required for topic writers only' });
  }
  if ((writer.schedule === 'weekly') !== (writer.weekday !== null)) {
    ctx.addIssue({ code: 'custom', path: ['weekday'], message: 'weekday is required for weekly writers only' });
  }
  if ((writer.about === 'authors') !== (writer.authors != null)) {
    ctx.addIssue({ code: 'custom', path: ['authors'], message: 'authors are required for authors writers only' });
  }
  if (writer.authors && new Set(writer.authors.map((author) => author.userId)).size !== writer.authors.length) {
    ctx.addIssue({ code: 'custom', path: ['authors'], message: 'an author can be picked once' });
  }
  // Authors writers ignore shape: the engine stores the default shape and never reads keywords.
  if (writer.about !== 'authors' && writer.shape === 'popular' && writer.keywords.length === 0) {
    ctx.addIssue({ code: 'custom', path: ['keywords'], message: 'niche hits need keywords' });
  }
});
export const studioWriterSchema = z.object({
  id: uuidSchema,
  name: z.string(), icon: z.string(), color: z.string(),
  about: studioAboutSchema,
  productId: uuidSchema.nullable(),
  /** Read live from the product; null when the product is gone. */
  productName: z.string().nullable(),
  topic: z.string().nullable(),
  shape: studioShapeSchema,
  keywords: z.array(z.string()),
  postsPerRun: postsPerRunSchema,
  schedule: studioScheduleSchema,
  weekday: studioWeekdaySchema.nullable(),
  time: timeSchema,
  timeZone: z.string(),
  active: z.boolean(),
  nextRunAt: instantSchema.nullable(),
  deletedAt: instantSchema.nullable(),
  /** Authors writers only (1-5), null otherwise. */
  authors: z.array(studioAuthorSchema).nullable(),
  createdAt: instantSchema,
  updatedAt: instantSchema,
});
export const writersListQuerySchema = z.object({ timeZoneHint: timeZoneHintSchema.optional() });
export const writersListResponseSchema = z.object({ today: isoDateSchema, timeZone: z.string(), items: z.array(studioWriterSchema) });
export const writerResponseSchema = z.object({ writer: studioWriterSchema });

// Keywords: GET keywords?about=; POST keywords/suggest
export const keywordsQuerySchema = z.object({ about: z.enum(['profile', 'product']) });
export const keywordsResponseSchema = z.object({ keywords: z.array(z.string()).max(5) });
export const keywordsSuggestSchema = z.object({ topic: z.string().trim().min(50).max(1000) }).strict();

// Context creators (the Authors picker's prefill): GET context-creators, the Context creators as author inputs (at most 3).
export const contextCreatorsResponseSchema = z.object({ creators: z.array(authorInputSchema).max(3) });

// Daily: POST daily/ensure. waiting = gates unmet (reason says which); failed = attempts exhausted.
export const dailyEnsureSchema = z.object({ timeZoneHint: timeZoneHintSchema.optional() }).strict();
export const dailyEnsureResponseSchema = z.object({
  state: z.enum(STUDIO_DAILY_STATES),
  reason: studioDailyReasonSchema.nullable(),
  today: isoDateSchema,
});

export type StudioAbout = z.infer<typeof studioAboutSchema>;
export type StudioAuthor = z.infer<typeof studioAuthorSchema>;
export type StudioAuthorInput = z.infer<typeof authorInputSchema>;
export type StudioAuthorStatus = z.infer<typeof studioAuthorStatusSchema>;
export type StudioAuthorSkipWhy = z.infer<typeof studioAuthorSkipSchema>;
/** One author of a run that gave no post, and why (the run's authorSkips). */
export type StudioAuthorSkip = { userId: string; handle: string; why: StudioAuthorSkipWhy };
export type StudioShape = z.infer<typeof studioShapeSchema>;
export type StudioPostStatus = z.infer<typeof studioPostStatusSchema>;
export type StudioTargetStatus = z.infer<typeof studioTargetStatusSchema>;
export type StudioRunStatus = z.infer<typeof studioRunStatusSchema>;
export type StudioSchedule = z.infer<typeof studioScheduleSchema>;
export type StudioWeekday = z.infer<typeof studioWeekdaySchema>;
export type StudioPost = z.infer<typeof studioPostSchema>;
export type PostsListQuery = z.infer<typeof postsListQuerySchema>;
export type PostsListResponse = z.infer<typeof postsListResponseSchema>;
export type StudioRun = z.infer<typeof studioRunSchema>;
export type RunsListQuery = z.infer<typeof runsListQuerySchema>;
export type RunsListResponse = z.infer<typeof runsListResponseSchema>;
export type WriterInput = z.infer<typeof writerInputSchema>;
export type StudioWriter = z.infer<typeof studioWriterSchema>;
export type KeywordsQuery = z.infer<typeof keywordsQuerySchema>;
export type KeywordsResponse = z.infer<typeof keywordsResponseSchema>;
export type DailyEnsure = z.infer<typeof dailyEnsureSchema>;
export type DailyEnsureResponse = z.infer<typeof dailyEnsureResponseSchema>;
