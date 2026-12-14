import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { isSelfHostOriginPair } from '@/lib/csp';
import { isXSendDisabled, X_SEND_REMEDY } from '@/lib/services/x-publish-mode';
import { getKey } from '@/lib/crypto';
import { readXConnectionView } from '@/lib/connections/x-connection-view';
import { resolveComposerXLength } from '@/lib/composer/x-length';
import {
  ComposerDraftError,
  connectedAccountId,
  createEntry,
  getEntry,
  livePlan,
  loadEntries,
  proposeNextSlot,
  unschedule,
  updateEntry,
  type ComposerScope,
} from '@/lib/composer-drafts/service';
import { slotLabel } from '@/lib/composer-drafts/mapping';
import type { ComposerEntry, ComposerPart } from '@/lib/composer-drafts/contract';
import { partBlockers } from '@/lib/composer-drafts/validation';
import { bookedInstants, confirmSchedulePlan, createSchedulePreview, ScheduleError } from '@/lib/posts/schedule-service';
import { isValidTimeZone } from '@/lib/posts/schedule-plan';
import { queueScheduleRowSchema } from '@/lib/queue/contract';
import { QueueScheduleError, validateSchedule } from '@/lib/queue/schedule-model';
import { planQueueReflow, putQueueSchedule, readQueueSchedule } from '@/lib/queue/schedule-service';
import { resolveOwnedProject } from '@/lib/projects/resolve';
import { keyAllows } from './api-contract';
import { McpToolError, mcpErrorOf } from './errors';
import { CONFIRM_TOKEN_MAX_LENGTH, openConfirmToken, sealConfirmToken, CONFIRM_TOKEN_TTL_MS, type ConfirmClaims } from './confirm-token';
import { everyTimes, LOCAL_SLOT_TIME_HINT, MIN_SPACING_MINUTES, parseTimeInput, placeBatch, wallClockOf, type TimeError } from './queue-plan';
import type { McpCall, McpToolRegistration } from './tools';
import { writeTool, type WriteOutput } from './write-tools';




const MAX_BATCH = 50;
const SLOTS_REMEDY = 'Check the days (seven values, Sunday first) and times (HH:mm), with at least 30 minutes between slots.';

type Scope = ComposerScope;
type Plan = { mode: 'times'; times: string[] } | { mode: 'every'; from: string; everyMinutes: number } | { mode: 'next_slots' };

/** Everything a placement needs about the account and its rules. */
interface QueueContext {
  scope: Scope;
  accountId: string;
  timeZone: string;
  charLimit: number;
  nowMs: number;
}

/** A post as a placement sees it: its entry, its plan revision when scheduled, and the refusal that already applies to it. */
interface Target {
  entry: ComposerEntry | null;
  planRevision: number | null;
  error: McpToolError | null;
}

/** A post whose time and content are fixed: what the token binds and what commit writes. */
interface PlannedItem {
  postId: string;
  ms: number;
  revision: number;
  planRevision: number | null;
  digest: string;
}

type ItemResult = { post_id: string; ok: true; at: string; label: string } | { post_id: string; ok: false; code: string; message: string };

const INVALID_TIME = new McpToolError('invalid_time', 'That time is not valid.', 'Send a local time such as 2026-12-01T09:30, or an ISO time with an offset.');
const AMBIGUOUS_TIME = new McpToolError('invalid_time', 'That local time happens twice (daylight saving).', 'Send an ISO time with an offset, such as 2026-11-01T01:30:00-05:00.');

const COMPOSER_ERRORS: Record<string, McpToolError> = {
  not_found: new McpToolError('not_found', 'That post does not exist or is not yours.', 'Check the id from posts_list, then retry.'),
  not_connected: new McpToolError('x_account_not_connected', 'No X account is connected.', 'Connect X in PostMine Account, then retry.'),
  token_expired: new McpToolError('x_account_reconnect_required', 'Your X account needs to be reconnected.', 'Reconnect X in PostMine Account, then retry.'),
  not_editable: new McpToolError('not_editable', 'This post cannot change in its current state.', 'Check its status with posts_list, then retry.'),
  not_schedulable: new McpToolError('not_schedulable', 'Only drafts and scheduled posts can be placed.', 'Check the status with posts_list, then retry.'),
  stale_revision: new McpToolError('stale_revision', 'The post changed while this call ran.', 'Read it again, then retry.'),
  stale_preview: new McpToolError('changed_since_preview', 'The post changed after the preview.', 'Run the preview again and confirm the new token.'),
  blocked: new McpToolError('post_blocked', 'This post cannot be scheduled as it is.', 'Fix the blockers in the composer, then retry.'),
  dst_gap: new McpToolError('invalid_time', 'That time does not exist in its time zone (daylight saving).', 'Pick another time, or send an ISO time with an offset.'),
};

/** Every failure of this module reaches the agent as one McpToolError: a stable code, a message and a remedy. */
function queueErrorOf(error: unknown): McpToolError {
  if (error instanceof McpToolError) return error;
  if ((error instanceof ComposerDraftError && error.code === 'x_send_disabled') ||
      (error instanceof ScheduleError && error.code === 'X_SEND_DISABLED')) {
    return new McpToolError('x_send_disabled', 'Local X publishing is disabled.', X_SEND_REMEDY);
  }
  if (error instanceof ComposerDraftError) {
    return COMPOSER_ERRORS[error.code] ?? new McpToolError(error.code, 'PostMine did not complete this change.', 'Check the post with posts_list, then retry.');
  }
  if (error instanceof ScheduleError) {
    if (error.code === 'INVALID_TIME' || error.code === 'DST_CHOICE_REQUIRED') return INVALID_TIME;
    // The schedule path's own code, lowercased, so the agent sees the reason PostMine itself uses.
    return new McpToolError(error.code.toLowerCase(), 'PostMine did not schedule this post.', 'Check the post and the time, preview again, then retry.');
  }
  if (error instanceof QueueScheduleError) {
    if (error.code === 'schedule_invalid_timezone') return new McpToolError('invalid_arguments', 'timeZone is not a known time zone.', 'Use an IANA zone such as America/New_York.');
    if (error.status === 409) return new McpToolError('changed_since_preview', 'The Queue changed while this call ran.', 'Run queue_slots_preview again.');
    if (error.status === 400) return new McpToolError('invalid_arguments', 'The weekly Queue slots are not valid.', SLOTS_REMEDY);
  }
  return mcpErrorOf(error);
}

async function guarded<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    throw queueErrorOf(error);
  }
}

function scopeOf(call: McpCall): Promise<Scope> {
  return resolveOwnedProject(call.userId, call.projectId).then((project) => ({ userId: call.userId, ...project }));
}

/**
 * The account and its rules: the connected X account with publish permission, the time zone (the one given, else the
 * Queue's, else UTC).
 */
async function queueContext(call: McpCall, requestedZone?: string): Promise<QueueContext> {
  const scope = await scopeOf(call);
  const accountId = await connectedAccountId(scope);
  const connection = await readXConnectionView(scope.userId, scope.workspaceId);
  if (!connection?.capabilities.publish) {
    throw new McpToolError('x_account_reconnect_required', 'Your X account needs to be reconnected.', 'Reconnect X in PostMine Account, then retry.');
  }
  const timeZone = requestedZone ?? (await readQueueSchedule(scope, accountId))?.timeZone ?? 'UTC';
  if (!isValidTimeZone(timeZone)) throw new McpToolError('invalid_arguments', 'timeZone is not a known time zone.', 'Use an IANA zone such as America/New_York.');
  const { charLimit } = await resolveComposerXLength(scope.workspaceId);
  return { scope, accountId, timeZone, charLimit, nowMs: Date.now() };
}

const textOf = (entry: ComposerEntry): string => entry.parts.map((part) => part.text).join('\n');
// 128 bits of sha256 are enough to bind a post's text to its preview, and keep the token small.
const digestOf = (text: string): string => createHash('sha256').update(text).digest('hex').slice(0, 32);

/** Binds the exact moves of a Queue change without carrying the list in the token (the list has no upper bound). */
const digestOfMoves = (moves: readonly { post_id: string; from: string; to: string }[]): string =>
  createHash('sha256').update(JSON.stringify(moves)).digest('hex').slice(0, 32);

async function targetsOf(ctx: QueueContext, postIds: readonly string[]): Promise<Map<string, Target>> {
  const entries = await loadEntries(ctx.scope, postIds);
  const targets = new Map<string, Target>();
  for (const postId of postIds) {
    const entry = entries.get(postId) ?? null;
    if (!entry) {
      targets.set(postId, { entry: null, planRevision: null, error: COMPOSER_ERRORS.not_found! });
      continue;
    }
    if (entry.status !== 'draft' && entry.status !== 'scheduled') {
      targets.set(postId, { entry, planRevision: null, error: COMPOSER_ERRORS.not_schedulable! });
      continue;
    }
    if (partBlockers(entry.parts, entry.threadOptions, ctx.charLimit).length > 0) {
      targets.set(postId, { entry, planRevision: null, error: COMPOSER_ERRORS.blocked! });
      continue;
    }
    const plan = entry.status === 'scheduled' ? await livePlan(ctx.scope, postId) : null;
    targets.set(postId, { entry, planRevision: plan?.plan_revision ?? null, error: null });
  }
  return targets;
}

type Judged = { ok: true } | { ok: false; code: string; message: string };

/**
 * Judges each post: its own refusal first, then the placement rules against the account's other scheduled instants. The
 * batch's own posts are left out of the booked set, so they never block each other except through the batch rules.
 */
async function judge(ctx: QueueContext, items: readonly { postId: string; ms: number }[], targets: Map<string, Target>): Promise<Map<string, Judged>> {
  const booked = (await bookedInstants(ctx.scope, ctx.accountId, items.map((item) => item.postId))).map((at) => Date.parse(at));
  const judged = new Map<string, Judged>();
  const placeable = items.filter((item) => {
    const error = targets.get(item.postId)?.error;
    if (error) judged.set(item.postId, { ok: false, code: error.code, message: error.message });
    return !error;
  });
  const verdicts = placeBatch(
    placeable.map((item) => ({ postId: item.postId, ms: item.ms, text: textOf(targets.get(item.postId)!.entry!) })),
    booked,
    { nowMs: ctx.nowMs },
  );
  placeable.forEach((item, index) => {
    const verdict = verdicts[index]!;
    judged.set(item.postId, verdict.ok ? { ok: true } : { ok: false, code: verdict.code, message: verdict.message });
  });
  return judged;
}

function resultOf(ctx: QueueContext, postId: string, ms: number, judged: Judged | undefined): ItemResult {
  if (judged?.ok) {
    const at = new Date(ms).toISOString();
    return { post_id: postId, ok: true, at, label: slotLabel(at, ctx.timeZone) };
  }
  const refusal = judged && !judged.ok ? judged : { code: 'not_placed', message: 'This post was not placed.' };
  return { post_id: postId, ok: false, code: refusal.code, message: refusal.message };
}

/** The instants of a plan, one per post in order. Next free slots are searched in turn, each clear of the ones before. */
async function instantsOf(ctx: QueueContext, postIds: readonly string[], plan: Plan): Promise<({ ms: number } | { error: McpToolError })[]> {
  if (plan.mode === 'next_slots') {
    const chosen: string[] = [];
    for (let index = 0; index < postIds.length; index++) {
      chosen.push(await proposeNextSlot(ctx.scope, {
        accountId: ctx.accountId, timeZone: ctx.timeZone, excludePostIds: postIds, notBefore: chosen.at(-1), extraBooked: chosen,
      }));
    }
    return chosen.map((at) => ({ ms: Date.parse(at) }));
  }
  if (plan.mode === 'every') {
    const from = parseTime(plan.from, ctx.timeZone);
    if ('error' in from) throw from.error;
    return everyTimes(from.ms, plan.everyMinutes, postIds.length).map((ms) => ({ ms }));
  }
  return plan.times.map((text) => parseTime(text, ctx.timeZone));
}

function parseTime(text: string, timeZone: string): { ms: number } | { error: McpToolError } {
  const parsed = parseTimeInput(text, timeZone);
  if ('ms' in parsed) return parsed;
  return { error: timeErrorOf(parsed.error) };
}

const timeErrorOf = (error: TimeError): McpToolError => (error === 'ambiguous_time' ? AMBIGUOUS_TIME : INVALID_TIME);

/**
 * The one planning step of preview and schedule_one: the instants, the judgement of every post, and the posts that
 * pass with the content they were judged on. Nothing is written.
 */
async function planPlacement(ctx: QueueContext, postIds: readonly string[], plan: Plan) {
  const targets = await targetsOf(ctx, postIds);
  const instants = await instantsOf(ctx, postIds, plan);
  const timed = postIds.map((postId, index) => ({ postId, instant: instants[index]! }));
  const usable = timed.flatMap(({ postId, instant }) => ('ms' in instant ? [{ postId, ms: instant.ms }] : []));
  const judged = await judge(ctx, usable, targets);
  const items: ItemResult[] = timed.map(({ postId, instant }) => ('ms' in instant
    ? resultOf(ctx, postId, instant.ms, judged.get(postId))
    : { post_id: postId, ok: false, code: instant.error.code, message: instant.error.message }));
  const passing: PlannedItem[] = usable.flatMap(({ postId, ms }) => {
    const target = targets.get(postId)!;
    if (judged.get(postId)?.ok !== true) return [];
    const entry = target.entry!;
    return [{ postId, ms, revision: entry.revision, planRevision: target.planRevision, digest: digestOf(textOf(entry)) }];
  });
  const previews = items.map((item) => {
    const entry = targets.get(item.post_id)?.entry;
    return { ...item, text: entry ? textOf(entry) : '' };
  });
  return { targets, items: previews, passing };
}

/** Places one post at one exact instant through the app's manual preview and confirm, the same path the composer takes. */
async function commit(ctx: QueueContext, item: PlannedItem): Promise<void> {
  const wall = wallClockOf(item.ms, ctx.timeZone);
  const planPart = item.planRevision !== null ? { expectedPlanRevision: item.planRevision } : {};
  const { preview } = await createSchedulePreview(ctx.scope, {
    mode: 'manual',
    projectId: ctx.scope.projectId,
    postId: item.postId,
    expectedRevision: item.revision,
    accountId: ctx.accountId,
    localDate: wall.localDate,
    localTime: wall.localTime,
    timeZone: ctx.timeZone,
    ...(wall.selectedOffsetMinutes !== undefined ? { selectedOffsetMinutes: wall.selectedOffsetMinutes } : {}),
    ...planPart,
  });
  // The wall clock must resolve back to the instant that was judged, or nothing is committed.
  if (Date.parse(preview.instantUtc) !== item.ms) throw INVALID_TIME;
  await confirmSchedulePlan(ctx.scope, {
    projectId: ctx.scope.projectId,
    previewId: preview.previewId,
    previewDigest: preview.previewDigest,
    actionId: randomUUID(),
    ...planPart,
  });
}

const scheduleBody = z.object({
  timeZone: z.string(),
  items: z.array(z.object({
    postId: z.string(), ms: z.number(), revision: z.number().int(), planRevision: z.number().int().nullable(), digest: z.string(),
  }).strict()),
}).strict();

const queueBody = z.object({
  rows: z.array(queueScheduleRowSchema),
  timeZone: z.string(),
  expectedRevision: z.number().int().nonnegative(),
  movedDigest: z.string(),
}).strict();

/** The token's checks: signed by this server, not expired, and issued to this user and this key for this kind of change. */
export function openFor<T extends z.ZodType>(call: McpCall, token: string, kind: ConfirmClaims['kind'], body: T): z.infer<T> {
  const opened = openConfirmToken(token, getKey(), Date.now());
  if (!opened.ok && opened.reason === 'expired') {
    throw new McpToolError('confirm_token_expired', 'This preview has expired.', 'Run the preview again, then confirm the new token.');
  }
  const refused = new McpToolError('confirm_token_invalid', 'This confirm token is not valid for this key.', 'Run the preview again with this key, then confirm the new token.');
  if (!opened.ok || opened.claims.kind !== kind || opened.claims.userId !== call.userId || opened.claims.keyId !== call.keyId) throw refused;
  const parsed = body.safeParse(opened.claims.body);
  if (!parsed.success) throw refused;
  return parsed.data;
}

export function sealFor(call: McpCall, kind: ConfirmClaims['kind'], body: Record<string, unknown>): { token: string; expiresAt: string } {
  const exp = Date.now() + CONFIRM_TOKEN_TTL_MS;
  return { token: sealConfirmToken({ kind, userId: call.userId, keyId: call.keyId, exp, body }, getKey()), expiresAt: new Date(exp).toISOString() };
}

/**
 * Confirm: each item is checked again (revision, plan revision, text digest), then the rules are judged once, before any
 * commit: spacing against the scheduled posts outside the batch and the batch's own new times, as the preview did. Then
 * each passing item is committed in turn. A failed move inside a partial confirm can leave a post closer than the spacing
 * to an unchanged time; the spacing is a soft rule, so that is accepted.
 */
async function confirmPlacement(ctx: QueueContext, claims: z.infer<typeof scheduleBody>): Promise<ItemResult[]> {
  const targets = await targetsOf(ctx, claims.items.map((item) => item.postId));
  const changed = (item: (typeof claims.items)[number]) => {
    const target = targets.get(item.postId);
    const entry = target?.entry;
    return !entry || entry.revision !== item.revision || target.planRevision !== item.planRevision || digestOf(textOf(entry)) !== item.digest;
  };
  const current = claims.items.filter((item) => !changed(item));
  const judged = await judge(ctx, current.map((item) => ({ postId: item.postId, ms: item.ms })), targets);
  const results: ItemResult[] = [];
  for (const item of claims.items) {
    if (changed(item)) {
      results.push({ post_id: item.postId, ok: false, code: 'changed_since_preview', message: 'The post changed or was already scheduled after the preview. Preview again.' });
      continue;
    }
    const verdict = judged.get(item.postId);
    if (verdict?.ok !== true) {
      results.push(resultOf(ctx, item.postId, item.ms, verdict));
      continue;
    }
    try {
      await commit(ctx, { postId: item.postId, ms: item.ms, revision: item.revision, planRevision: item.planRevision, digest: item.digest });
      results.push(resultOf(ctx, item.postId, item.ms, verdict));
    } catch (error) {
      const mapped = queueErrorOf(error);
      results.push({ post_id: item.postId, ok: false, code: mapped.code, message: mapped.message });
    }
  }
  return results;
}

function outcomeOf(results: readonly { ok: boolean }[]): 'ok' | 'partial' | 'error' {
  const succeeded = results.filter((result) => result.ok).length;
  return succeeded === 0 ? 'error' : succeeded === results.length ? 'ok' : 'partial';
}

/** Read tools that do not write: the same scope rule as the writes (a read-only key is refused), no audit row, no idempotency. */
export function previewTool<S extends z.ZodRawShape>(call: McpCall, name: string, description: string, input: S,
  run: (args: z.infer<z.ZodObject<S>>) => Promise<unknown>): McpToolRegistration {
  const schema = z.object(input);
  return {
    name,
    kind: 'preview',
    description,
    input,
    handler: async (raw) => {
      if (!keyAllows(call.scopes, 'write')) {
        throw new McpToolError('insufficient_scope', 'This API key cannot make this change.', 'Create a key with write access in PostMine Account > API keys.');
      }
      const args = schema.parse(raw) as z.infer<z.ZodObject<S>>;
      return guarded(() => run(args));
    },
  };
}

const timeText = z.string().min(1).max(40)
  .describe('A local time such as 2026-12-01T09:30 (in the time zone you name), or an ISO time with an offset such as 2026-12-01T09:30:00+05:00.');

const planSchema = z.discriminatedUnion('mode', [
  z.object({ mode: z.literal('times'), times: z.array(timeText).min(1).max(MAX_BATCH).describe('One time per post, in the order of post_ids.') }).strict(),
  z.object({
    mode: z.literal('every'),
    from: timeText,
    everyMinutes: z.number().int().min(MIN_SPACING_MINUTES).max(10080).describe('Minutes between posts (15 to 10080). The first post goes at from.'),
  }).strict(),
  z.object({ mode: z.literal('next_slots') }).strict().describe('The next free Queue slots, in post order.'),
]);

const postIdsShape = z.array(z.uuid()).min(1).max(MAX_BATCH).describe('Post ids from posts_list (drafts or scheduled posts), up to 50.');
const timeZoneShape = z.string().min(1).max(64).optional()
  .describe('IANA time zone for local times, such as America/New_York. Default: your Queue time zone, else UTC.');

/** A write tool whose every failure, scope and project lookup included, reaches the agent as a mapped McpToolError. */
/** A write that acts at once with no preview: the chat never gets it (its kind is `execute`). */
function executeTool(tool: McpToolRegistration): McpToolRegistration {
  return { ...tool, kind: 'execute' };
}

function queueWrite<S extends z.ZodRawShape>(call: McpCall, name: string, description: string, input: S,
  run: (args: z.infer<z.ZodObject<S>>) => Promise<WriteOutput>,
  targets?: (args: z.infer<z.ZodObject<S>>) => string[], claimToken = false): McpToolRegistration {
  return writeTool(call, name, description, input, (args) => guarded(() => run(args)), targets, claimToken);
}

export function mcpQueueWriteTools(call: McpCall): McpToolRegistration[] {
  const selfHost = isSelfHostOriginPair();
  const disabled = isXSendDisabled();
  const unavailable = 'Scheduling is disabled. ' + X_SEND_REMEDY;
  const localSlots = 'Requires write access and a connected X account with publish permission.' + (disabled ? ' Nothing is sent locally.' : '');
  return [
    queueWrite(call, 'draft_create', 'Create a draft post from text. It is saved as a draft and is not scheduled.',
      { text: z.string().min(1).max(25000).describe('The post text.') },
      async ({ text }) => {
        const scope = await scopeOf(call);
        const part: ComposerPart = { id: randomUUID(), text, photos: [], gif: null, poll: null, disclosures: { paidPartnership: false, madeWithAi: false } };
        const entry = await guarded(() => createEntry(scope, { parts: [part] }));
        return { response: { post_id: entry.id, status: entry.status, revision: entry.revision }, targetIds: [entry.id] };
      }),

    queueWrite(call, 'thread_create', 'Save a thread as one draft: 2 to 10 posts in order, each one post of its own (no numbering, no separator lines). It is saved as a draft thread and is not scheduled.',
      { posts: z.array(z.string().min(1).max(25000)).min(2).max(10).describe('The posts of the thread, in order, one text each.') },
      async ({ posts }) => {
        const scope = await scopeOf(call);
        const parts: ComposerPart[] = posts.map((text) => ({ id: randomUUID(), text, photos: [], gif: null, poll: null, disclosures: { paidPartnership: false, madeWithAi: false } }));
        const entry = await guarded(() => createEntry(scope, { parts }));
        return {
          response: { post_id: entry.id, status: entry.status, revision: entry.revision, posts: parts.map((part, index) => ({ id: `${entry.id}:${index + 1}`, text: part.text })) },
          targetIds: [entry.id],
        };
      }),

    previewTool(call, 'draft_update_preview', 'Preview a new text for one draft or scheduled post that has not gone out. A scheduled post keeps its Queue slot. Shows the text before and after, and returns a token valid for 10 minutes. Nothing changes until draft_update_confirm. A thread is edited in PostMine.',
      { post_id: z.uuid().describe('Post id from posts_list.'), text: z.string().min(1).max(25000).describe('The new post text.') },
      async ({ post_id, text }) => {
        const scope = await scopeOf(call);
        const entry = await guarded(() => getEntry(scope, post_id));
        if (entry.status !== 'draft' && entry.status !== 'scheduled') {
          throw new McpToolError('not_editable', 'Only drafts and scheduled posts that have not gone out can change.', 'Check the status with posts_list, then retry.');
        }
        if (entry.parts.length !== 1) throw new McpToolError('thread_not_supported', 'draft_update_preview edits one-post text only.', 'Edit this thread in PostMine.');
        const sealed = sealFor(call, 'draft', { post_id, revision: entry.revision, text });
        return { post_id, before: entry.parts[0]!.text, text, token: sealed.token, expiresAt: sealed.expiresAt };
      }),

    writeTool(call, 'draft_update_confirm', 'Apply the text change that a draft_update_preview token listed, only after the user approved it. The post must be unchanged since the preview; if it changed, nothing is applied.',
      { token: z.string().min(1).max(CONFIRM_TOKEN_MAX_LENGTH).describe('The token from draft_update_preview.') },
      async ({ token }) => {
        const body = openFor(call, token, 'draft', z.object({ post_id: z.string(), revision: z.number().int(), text: z.string() }).strict());
        const scope = await scopeOf(call);
        const entry = await guarded(() => getEntry(scope, body.post_id));
        if (entry.revision !== body.revision) {
          throw new McpToolError('changed_since_preview', 'This post changed after the preview, so nothing was applied.', 'Run draft_update_preview again.');
        }
        const updated = await guarded(() => updateEntry(scope, body.post_id, { expectedRevision: entry.revision, parts: [{ ...entry.parts[0]!, text: body.text }] }));
        return { response: { post_id: body.post_id, status: updated.status, revision: updated.revision }, targetIds: [body.post_id] };
      }, () => [], true),

    previewTool(call, 'unschedule_preview', 'Preview moving one scheduled post back to drafts. Its text is kept and the post is not deleted. Returns the post and a token valid for 10 minutes. Nothing changes until unschedule_confirm.',
      { post_id: z.uuid().describe('Post id from posts_list (scheduled tab).') },
      async ({ post_id }) => {
        const scope = await scopeOf(call);
        const entry = await guarded(() => getEntry(scope, post_id));
        if (entry.status !== 'scheduled') throw new McpToolError('not_scheduled', 'Only a scheduled post can move back to drafts.', 'Check the status with posts_list, then retry.');
        const sealed = sealFor(call, 'unschedule', { post_id, revision: entry.revision });
        return { post_id, text: entry.parts.map((part) => part.text).join('\n\n'), token: sealed.token, expiresAt: sealed.expiresAt };
      }),

    writeTool(call, 'unschedule_confirm', 'Move the post that an unschedule_preview token named back to drafts, only after the user approved it. The post must be unchanged since the preview.',
      { token: z.string().min(1).max(CONFIRM_TOKEN_MAX_LENGTH).describe('The token from unschedule_preview.') },
      async ({ token }) => {
        const body = openFor(call, token, 'unschedule', z.object({ post_id: z.string(), revision: z.number().int() }).strict());
        const scope = await scopeOf(call);
        const entry = await guarded(() => getEntry(scope, body.post_id));
        if (entry.revision !== body.revision) {
          throw new McpToolError('changed_since_preview', 'This post changed after the preview, so nothing was moved.', 'Run unschedule_preview again.');
        }
        const moved = await guarded(() => unschedule(scope, body.post_id));
        return { response: { post_id: body.post_id, status: moved.status }, targetIds: [body.post_id] };
      }, () => [], true),

    executeTool(queueWrite(call, 'schedule_one', disabled ? unavailable
      : 'Schedule or move one draft or scheduled post now: to a local time or an ISO time with an offset, or to "next_slot" (the next free Queue slot). A local time is read in the timeZone you pass (an IANA zone such as America/New_York), else in your Queue time zone. Posts go out only through PostMine\'s own publisher at that time.',
      { post_id: z.uuid().describe('Post id from posts_list.'), at: z.union([z.literal('next_slot'), timeText]).describe('"next_slot", or a time.'), timeZone: timeZoneShape },
      async ({ post_id, at, timeZone }) => {
        const ctx = await guarded(() => queueContext(call, timeZone));
        const plan: Plan = at === 'next_slot' ? { mode: 'next_slots' } : { mode: 'times', times: [at] };
        const placement = await guarded(() => planPlacement(ctx, [post_id], plan));
        const [only] = placement.items;
        const [item] = placement.passing;
        if (!item || !only || !only.ok) {
          throw new McpToolError(only && !only.ok ? only.code : 'not_placed', only && !only.ok ? only.message : 'This post was not placed.', 'Pick another time, or use "next_slot".');
        }
        await guarded(() => commit(ctx, item));
        return { response: { post_id, at: only.at, label: only.label }, targetIds: [post_id] };
      },
      ({ post_id }) => [post_id])),

    previewTool(call, 'schedule_preview', selfHost
      ? `Preview only. Show proposed Queue times for up to 50 posts using times, every or next_slots. ${LOCAL_SLOT_TIME_HINT}${disabled ? ' Direct scheduling, rescheduling and sending are disabled locally. Do not offer to confirm this preview.' : ' Show the preview and use schedule_confirm only after approval.'}`
      : 'Preview a Queue batch of up to 50 posts: plan "times" (one time per post), "every" (N minutes from a start time) or "next_slots" (the next free Queue slots). Local times are read in the timeZone you pass (an IANA zone such as America/New_York), else in your Queue time zone. Lists each post with its time and returns a token valid for 10 minutes. Nothing is scheduled. Show the list to the user; schedule only after they approve it, with schedule_confirm.',
      { post_ids: postIdsShape, plan: planSchema, timeZone: timeZoneShape },
      async ({ post_ids, plan, timeZone }) => {
        if (new Set(post_ids).size !== post_ids.length) throw new McpToolError('invalid_arguments', 'post_ids must not repeat a post.', 'Send each post id once.');
        if (plan.mode === 'times' && plan.times.length !== post_ids.length) {
          throw new McpToolError('invalid_arguments', 'plan.times needs one time for each post id.', 'Send as many times as post_ids, in the same order.');
        }
        const ctx = await queueContext(call, timeZone);
        const placement = await planPlacement(ctx, post_ids, plan);
        const sealed = !disabled && placement.passing.length > 0 ? sealFor(call, 'schedule', {
          timeZone: ctx.timeZone,
          items: placement.passing.map((item) => ({ postId: item.postId, ms: item.ms, revision: item.revision, planRevision: item.planRevision, digest: item.digest })),
        }) : null;
        return { timeZone: ctx.timeZone, items: placement.items, token: sealed?.token ?? null, expiresAt: sealed?.expiresAt ?? null };
      }),

    queueWrite(call, 'schedule_confirm', disabled ? unavailable
      : 'Schedule exactly the posts that a schedule_preview token listed, and only after the user approved the preview. Each post is checked again: its text, its time and every rule. Partial success is allowed; the result gives one answer per post. A token confirms once: a repeat returns the first answer and changes nothing.',
      { token: z.string().min(1).max(CONFIRM_TOKEN_MAX_LENGTH).describe('The token from schedule_preview.') },
      async ({ token }) => {
        const body = openFor(call, token, 'schedule', scheduleBody);
        const ctx = await guarded(() => queueContext(call, body.timeZone));
        const results = await confirmPlacement(ctx, body);
        return {
          response: { succeeded: results.filter((result) => result.ok).length, failed: results.filter((result) => !result.ok).length, results },
          targetIds: body.items.map((item) => item.postId),
          outcome: outcomeOf(results),
        };
      }, undefined, true),

    previewTool(call, 'queue_slots_preview', selfHost
      ? `Preview weekly Queue slots. Lists eligible posts scheduled for the future that would move, including restored posts. The token lasts 10 minutes. Nothing changes until queue_slots_confirm. ${localSlots}`
      : 'Preview a new set of weekly Queue slots. Each row has time (HH:mm) and days (seven booleans, Sunday first). Lists the scheduled posts that would move and returns a token valid for 10 minutes. Nothing changes until queue_slots_confirm.',
      { rows: z.array(queueScheduleRowSchema).max(48).describe('Weekly slots: { time: "HH:mm", days: seven booleans, Sunday first }.'), timeZone: z.string().min(1).max(64).describe('IANA time zone of the slots.') },
      async ({ rows, timeZone }) => {
        const ctx = await queueContext(call, timeZone);
        const schedule = validateSchedule(rows, timeZone);
        const previous = await readQueueSchedule(ctx.scope, ctx.accountId);
        const expectedRevision = previous?.revision ?? 0;
        const { assignments } = await planQueueReflow(ctx.scope, ctx.accountId, previous, { rows: schedule, timeZone }, new Date().toISOString());
        const moved = assignments.map((move) => ({ post_id: move.id, from: move.from, to: move.to }));
        const sealed = sealFor(call, 'queue_slots', { rows: schedule, timeZone, expectedRevision, movedDigest: digestOfMoves(moved) });
        return { rows: schedule, timeZone, expectedRevision, moved, token: sealed.token, expiresAt: sealed.expiresAt };
      }),

    queueWrite(call, 'queue_slots_confirm', selfHost
      ? `After user approval, use the queue_slots_preview token once to save weekly slots and move the listed scheduled posts, including restored posts. If the Queue or moves changed, nothing is saved and you must preview again. ${localSlots}`
      : 'Replace your weekly Queue slots with the set that a queue_slots_preview token showed, only after the user approved the preview, and move the posts it listed. If the Queue changed since the preview, nothing is saved and you preview again. A token confirms once.',
      { token: z.string().min(1).max(CONFIRM_TOKEN_MAX_LENGTH).describe('The token from queue_slots_preview.') },
      async ({ token }) => {
        const body = openFor(call, token, 'queue_slots', queueBody);
        const ctx = await guarded(() => queueContext(call, body.timeZone));
        const previous = await readQueueSchedule(ctx.scope, ctx.accountId);
        const { assignments } = await planQueueReflow(ctx.scope, ctx.accountId, previous, { rows: body.rows, timeZone: body.timeZone }, new Date().toISOString());
        const planned = assignments.map((move) => ({ post_id: move.id, from: move.from, to: move.to }));
        const unchanged = (previous?.revision ?? 0) === body.expectedRevision && digestOfMoves(planned) === body.movedDigest;
        if (!unchanged) throw new McpToolError('changed_since_preview', 'The Queue changed after the preview.', 'Run queue_slots_preview again, then confirm the new token.');
        const saved = await guarded(() => putQueueSchedule(ctx.scope, ctx.accountId, {
          rows: body.rows, timeZone: body.timeZone, expectedRevision: body.expectedRevision,
        }));
        const moved = saved.moved.map((move) => ({ post_id: move.id, from: move.from, to: move.to }));
        return { response: { schedule: saved.schedule, moved }, targetIds: moved.map((move) => move.post_id), outcome: 'ok' };
      }, undefined, true),
  ];
}
