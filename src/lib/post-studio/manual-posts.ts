import 'server-only';




import { isSelfHostOriginPair } from '@/lib/csp';
import { generalAiReady } from '@/lib/selfhost-jobs';
import { createHash } from 'node:crypto';
import { readAiContext, resolveAiContextScope } from '@/lib/ai-context/context';
import type { AiContext } from '@/lib/ai-context/types';
import { CREDIT_UNIT_SCALE } from '@/lib/ai-credits/arithmetic';
import { readAiAdmissionContext } from '@/lib/ai-credits/entitlements';
import { AI_ACTION_PRICES } from '@/lib/ai-credits/quote';
import { recordComposerProviderCalls } from '@/lib/composer/charging';
import { logEvent, logWarn } from '@/lib/log';
import { DeadlineError, withDeadline } from '@/lib/services/deadline';
import { compactWhitespace } from '@/lib/services/html-text';
import { currentChatCall } from '@/lib/mcp/call-context';
import { createAdminSupabase } from '@/lib/services/supabase';
import type { StudioShape } from './contract';
import { resolveStudioDay } from './day';
import { generateStudioPost, type StudioPostInput, type StudioPostResult, StudioPostError } from './generate';
import { MAX_POST_ATTEMPTS } from './runner';

/** Posts one call may ask for. */
export const MANUAL_POST_MAX = 10;
const POST_CREDITS = AI_ACTION_PRICES.postGenerate;
const POST_UNITS = BigInt(POST_CREDITS) * CREDIT_UNIT_SCALE;

/** The balance covers no post at the start of the call: nothing is generated or saved. */
export class ManualCreditsRefused extends Error {
  constructor() { super('insufficient_credits'); this.name = 'ManualCreditsRefused'; }
}

export type ManualPost = {
  id: string; text: string; about: 'profile' | 'topic' | null; aboutLabel: string | null; shape: StudioShape | null; localDay: string;
};
/**
 * `failed`: a post that failed generation every attempt, or whose save the database refused (neither charged).
 * `unknown`: a save whose answer was lost and could not be confirmed (`message` says so); it may or may not exist.
 * `notSaved`: a post not written because the balance did not cover it (`creditsRanOut`); not a failure.
 */
export type ManualResult = {
  requested: number; saved: number; failed: number; unknown: number; notSaved: number; creditsRanOut: boolean; creditsSpent: number;
  posts: ManualPost[]; message: string | null;
};
/** One call's posts: how they are stored (label, shape) and what the generator is given. */
export type ManualPlan = {
  about: 'profile' | 'topic';
  aboutLabel: string | null;
  storedShape: StudioShape | null;
  generate: Pick<StudioPostInput, 'about' | 'aboutLabel' | 'shape' | 'sample' | 'keyword' | 'chat'>;
};
export type ManualScope = { userId: string; workspaceId: string; projectId: string; requestPrefix: string };

/** A post about a topic the caller gave. */
export function topicPlan(topic: string, language?: 'en' | 'ru'): ManualPlan {
  return { about: 'topic', aboutLabel: topic, storedShape: 'free', generate: { about: 'topic', aboutLabel: topic, shape: 'free', chat: { language } } };
}

/**
 * The topic of a Context post. Post k of a call takes the k-th angle the Context offers (a product, its latest update, an
 * interest, a lesson), so one call's posts differ; the About text is background, never the subject of all of them.
 */
export function contextTopic(context: AiContext, index: number): string {
  const product = context.products[0];
  const updated = context.products.find((item) => item.updates.length > 0);
  const angles = [
    product ? `the problem ${product.name ?? product.url} solves, and what the author learned solving it` : null,
    updated ? `the latest update on ${updated.name ?? updated.url}` : null,
    ...context.sections.interests.niches.slice(0, 2).map((niche) => `${niche}: a point of view for people who care about it`),
    'a lesson the author learned from their own work, as the Context tells it',
  ].filter((angle): angle is string => angle !== null);
  return angles[index % angles.length]!;
}

/** Post `index` of a Context call (see contextTopic). */
export const contextPlanOf = (index: number, context: AiContext, language?: 'en' | 'ru'): ManualPlan => topicPlan(contextTopic(context, index), language);

/** A label line of the author's own posts ("Build in public | Nov 2") is not part of the structure: a remix must not copy its date. */
export function withoutDateLabel(text: string): string {
  return text.replace(/^[^\n|]{1,60}\|\s*[A-Za-z]{3,9}\s+\d{1,2}\s*(?:\n+|$)/, '');
}

/** A remix: the source post's structure (the generator's `popular` shape) with the brief's content. Stored with no shape. */
export function remixPlan(sourceText: string, brief: string, language?: 'en' | 'ru'): ManualPlan {
  return {
    about: 'topic', aboutLabel: brief, storedShape: null,
    generate: { about: 'topic', aboutLabel: brief, shape: 'popular', sample: { text: withoutDateLabel(sourceText) }, keyword: brief, chat: { language } },
  };
}

/** The request id of a call: one per (principal, idempotency key), so two keys never share a charge. */
export function requestPrefixOf(principal: string, idempotencyKey: string): string {
  return `studio-mcp:${createHash('sha256').update(`${principal}\n${idempotencyKey}`).digest('hex').slice(0, 40)}`;
}

/**
 * A post's generation: any failure (a provider error, a quality rejection, an unexpected error) is tried again, up to
 * MAX_POST_ATTEMPTS attempts in all. Only the last failure reports the post as failed.
 */
async function generateWithRetry(input: Omit<StudioPostInput, 'beforeRequest'>): Promise<StudioPostResult> {
  for (let attempt = 1; attempt < MAX_POST_ATTEMPTS; attempt++) {
    try {
      return await generateStudioPost(input);
    } catch {
      // The next attempt runs; the last one below reports the failure.
    }
  }
  return generateStudioPost(input);
}

/** The answer of one save call: the RPC's data, or its error. A transport error has no PostgREST code. */
type SaveAnswer = { data: { status?: string; postId?: string } | null; error: { message: string; code?: string } | null };
const isTransport = (answer: SaveAnswer) => answer.error !== null && !answer.error.code;

type Commit = { kind: 'saved'; post: ManualPost } | { kind: 'credits' } | { kind: 'failed' } | { kind: 'unknown' };

/** A post still being written after GENERATION_MS is dropped: it is not saved, so it is not charged. */
const GENERATION_MS = 180_000;
export const TIMEOUT_MESSAGE = 'Writing took too long for some posts. Those posts were not saved or charged.';

/** The message of a post whose save could not be confirmed (the answer was lost and the lookup found no row, or failed). */
export const UNKNOWN_SAVE_MESSAGE = 'Could not confirm this post was saved. Check Review.';

/**
 * Writes posts: `planFor` gives post `index` its plan (a Context call gives each post its own topic). Admission reads the balance
 * once: it decides min(count, floor(balance / 3)) posts to generate, and none at all when that is 0 (ManualCreditsRefused).
 * The generated posts are all awaited, then saved in order. A save the
 * balance refuses ends the saves; the rest are not saved for credits. A save with a transport error is retried once with the
 * same key; if it still has no answer, the stored answer for that key decides.
 */
export async function savePosts(scope: ManualScope, planFor: (index: number, context: AiContext) => ManualPlan, count: number): Promise<ManualResult> {
  const started = Date.now();
  const { userId, workspaceId, projectId, requestPrefix } = scope;
  if (!generalAiReady()) throw new Error('model_unavailable');
  const local = isSelfHostOriginPair();
  const price = local ? 0 : POST_CREDITS;
  const admin = createAdminSupabase();
  const context = await readAiContext(await resolveAiContextScope(userId, workspaceId));
  const { today } = await resolveStudioDay({ userId, workspaceId, projectId });
  const admission = local ? null : await readAiAdmissionContext(admin, { accountId: userId });
  let generateCount = count;
  if (!local) {
    const ai = admission!.snapshot.resources.ai;
    const affordable = ai.kind === 'metered' ? Number(ai.availableUnits / POST_UNITS) : 0;
    if (affordable === 0) throw new ManualCreditsRefused();
    generateCount = Math.min(count, affordable);
  }

  const inserted = await admin.from('studio_runs')
    .insert({ user_id: userId, kind: 'manual', writer_id: null, posts_target: count, status: 'running' }).select('id').single();
  if (inserted.error) throw new Error(`studio manual run insert failed: ${inserted.error.message}`);
  const runId = inserted.data.id as string;
  const spend = { feature: 'post_studio' as const, userId, workspaceId };

  const closeRun = async (fields: { status: 'done' | 'failed'; error_code: string | null; posts_done: number; credits: number }) => {
    const closed = await admin.from('studio_runs').update({ ...fields, finished_at: new Date().toISOString() }).eq('id', runId);
    if (closed.error) logWarn('post-studio', 'manual_run_close_failed', { runId });
  };

  const callSave = async (index: number, text: string): Promise<SaveAnswer> => {
    const plan = planFor(index, context);
    try {
      const args = {
        p_user: userId, p_workspace: workspaceId, p_run: runId, p_day: today, p_call: requestPrefix, p_index: index,
        p_post: { about: plan.about, about_label: plan.aboutLabel, shape: plan.storedShape, text },
      };
      const answer = local
        ? await admin.rpc('selfhost_studio_manual_post_commit', args)
        : await admin.rpc('studio_manual_post_commit', {
          ...args, p_policy_version: admission!.policyVersion,
          p_fingerprint: createHash('sha256').update(`${requestPrefix}:${index}\n${text}`).digest('hex'),
        });
      return { data: answer.data as SaveAnswer['data'], error: answer.error ? { message: answer.error.message, code: answer.error.code } : null };
    } catch (error) {
      return { data: null, error: { message: error instanceof Error ? error.message : 'transport' } };
    }
  };

  /**
   * The saved post. Its provider calls are recorded here, once per post: a save answered 'saved' or 'replay' (or found stored
   * after a lost answer) is the first time its calls are recorded, since a lost answer never reached the recording below.
   */
  const withPost = async (index: number, postId: string, generated: StudioPostResult): Promise<Commit> => {
    const plan = planFor(index, context);
    const requestId = `${requestPrefix}:${index}`;
    if (!local) await recordComposerProviderCalls({ accountId: userId, requestId, attempt: 1, telemetries: generated.telemetry, contributingTelemetryIndex: null })
      .catch(() => logWarn('post-studio', 'manual_provider_record_failed', { requestId }));
    return { kind: 'saved', post: { id: postId, text: generated.text, about: plan.about, aboutLabel: plan.aboutLabel, shape: plan.storedShape, localDay: today } };
  };

  /** One save, keyed by (call, index). Only a 'saved' or 'replay' answer, or a stored row, means a post exists and is charged once. */
  const commit = async (index: number, generated: StudioPostResult): Promise<Commit> => {
    let answer = await callSave(index, generated.text);
    if (isTransport(answer)) {
      logWarn('post-studio', 'manual_save_retry', { index });
      answer = await callSave(index, generated.text);
    }
    if (isTransport(answer)) {
      // Not confirmed: no stored row, or the lookup itself failed. The post may or may not exist, so nothing is claimed about it.
      if (local) {
        const stored = await admin.from('studio_manual_saves').select('post_id, studio_posts!inner(id)')
          .eq('user_id', userId).eq('request_id', requestPrefix).eq('post_index', index)
          .eq('studio_posts.run_id', runId).maybeSingle().then((read) => read, () => null);
        return stored?.data ? withPost(index, String(stored.data.post_id), generated) : { kind: 'unknown' };
      }
      const stored = await admin.from('studio_manual_saves').select('post_id').eq('user_id', userId)
        .eq('request_id', requestPrefix).eq('post_index', index).maybeSingle().then((read) => read, () => null);
      if (stored?.data) return withPost(index, String(stored.data.post_id), generated);
      logWarn('post-studio', 'manual_commit_unknown', { index });
      return { kind: 'unknown' };
    }
    if (answer.error?.message === 'insufficient_balance') return { kind: 'credits' };
    if (answer.error || !answer.data?.postId || (answer.data.status !== 'saved' && answer.data.status !== 'replay')) {
      logWarn('post-studio', 'manual_commit_failed', { index });
      return { kind: 'failed' };
    }
    return withPost(index, answer.data.postId, generated);
  };

  const posts: ManualPost[] = [];
  const seen = new Set<string>();
  let failed = 0;
  let unknown = 0;
  let refused = false;
  let timedOut = false;
  try {
    const generated = await Promise.allSettled(Array.from({ length: generateCount },
      (_, index) => withDeadline(generateWithRetry({ ...planFor(index, context).generate, aiContext: context, spend }), GENERATION_MS)));
    for (const [index, outcome] of generated.entries()) {
      if (outcome.status === 'rejected') {
        failed++;
        if (outcome.reason instanceof DeadlineError) timedOut = true;
        logWarn('post-studio', 'manual_post_failed', { reason: outcome.reason instanceof StudioPostError ? outcome.reason.reason : 'unexpected' });
        continue;
      }
      // A stop by the user saves nothing more: the posts generated so far that are not saved are not charged.
      if (refused || currentChatCall()?.stopped?.()) continue;
      const key = compactWhitespace(outcome.value.text);
      if (seen.has(key)) {
        failed++;
        continue;
      }
      const saved = await commit(index, outcome.value);
      // A lost answer may already have saved and charged the text under this index.
      if (saved.kind === 'saved' || saved.kind === 'unknown') seen.add(key);
      if (saved.kind === 'saved') posts.push(saved.post);
      else if (saved.kind === 'credits') refused = true;
      else if (saved.kind === 'unknown') unknown++;
      else failed++;
    }
  } catch (error) {
    await closeRun({ status: 'failed', error_code: 'run_error', posts_done: posts.length, credits: posts.length * price });
    throw error;
  }
  const saved = posts.length;
  const notSaved = count - saved - failed - unknown;
  const creditsRanOut = refused || generateCount < count;
  await closeRun({
    status: 'done', error_code: creditsRanOut ? 'insufficient_credits' : unknown > 0 ? 'save_unconfirmed' : failed > 0 ? 'post_failed' : null,
    posts_done: saved, credits: saved * price,
  });
  logEvent('post-studio', 'manual_posts', { requested: count, saved, failed, unknown, notSaved, creditsRanOut, durationMs: Date.now() - started });
  return {
    requested: count, saved, failed, unknown, notSaved, creditsRanOut, creditsSpent: saved * price, posts,
    message: unknown > 0 ? UNKNOWN_SAVE_MESSAGE : timedOut ? TIMEOUT_MESSAGE : null,
  };
}
