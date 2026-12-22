 
import 'server-only';

import { randomUUID } from 'node:crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import { z } from 'zod';
import {
  effectiveObjectPrompt,
  generateObjectWithLadder,
  policyWalkBudgetMs,
  type RungAttempt,
} from '@/lib/adapt/generate-with-ladder';
import { POLICY_LADDER } from '@/lib/adapt/model-ladder';
import { estimatedLlmCostUsd } from '@/lib/adapt/model-pricing';
import { logEvent, logWarn } from '@/lib/log';
import { createAdminSupabase } from '@/lib/services/supabase';
import { isSelfHostOriginPair } from '@/lib/csp';
import { canStartMixedJob, canStartXRead, generalAiReady } from '@/lib/selfhost-jobs';
import { trackServer } from '@/lib/analytics-server';
import { xGateway } from '@/lib/x-gateway';
import { X_CREDIT_ESTIMATE_USD } from '@/lib/x-gateway/operations';
import { redactXAccountId } from './x-voice-provenance';
import { listOwnPosts } from '@/lib/x-analytics/store';
import { STYLE_AUDIENCE_MAX_CHARS, STYLE_VOCABULARY_MAX_CHARS } from './style-limits';
import { composeStyleVocabulary, measuredStyleParagraphs } from './stylometry';
import type { OwnPost, XAnalyticsScope } from '@/lib/x-analytics/types';
import { raced, isExpired, styleWalk, STYLE_GUIDE_QUOTA, STYLE_MIN_POST_CHARS, STYLE_POST_SAMPLE_CAP } from '@/lib/x-analytics/owner-quotas';
import { MAX_TONE_INPUT_BYTES } from './input-budget';

/** `tone_detected` for the workspace owner: background callers hold no session, so the owner id comes from the row. */
async function trackToneDetected(
  admin: SupabaseClient,
  workspaceId: string,
  props: { sources: number; insufficient: boolean },
): Promise<void> {
  try {
    const { data } = await admin.from('workspaces').select('owner_id').eq('id', workspaceId).maybeSingle();
    if (data?.owner_id) void trackServer('tone_detected', { userId: data.owner_id, props });
  } catch {
    // Analytics never fails a tone write.
  }
}

export const MAX_TONE_POSTS = 100;
export const MIN_TONE_SAMPLES = 3;
/** Tone profile plus the two Style Guide proses (up to 600 + 2000 characters). */
export const MAX_TONE_OUTPUT_TOKENS = 1_600;
/** The model's Style & Vocabulary prose budget; the code-rendered measured block takes the rest of STYLE_VOCABULARY_MAX_CHARS. */
export const STYLE_VOCABULARY_PROSE_CHARS = 800;
/** Per-attempt budget of every router step: the primary, its retry and the fallback. */
export const TONE_ATTEMPT_DEADLINE_MS = 15_000;
/** Deadline of the X owner-post lookup, before any model work starts. */
export const TONE_LOOKUP_DEADLINE_MS = 15_000;


export const TONE_MODEL_DEADLINE_MS = policyWalkBudgetMs(TONE_ATTEMPT_DEADLINE_MS);

export const TONE_MODEL_COST_CEILING_USD = 0.15;
 
export const OWN_POST_WINDOW_WAIT_MS = 90_000;
 
const OWN_POST_WINDOW_POLL_MS = 3_000;
const INITIAL_RETRY_DELAY_MS = 60 * 60 * 1_000;
 
const TONE_LADDER = POLICY_LADDER;
// Model cost includes every billed attempt, priced by the provider that served that attempt.

export const toneProfileSchema = z.object({
  traits: z.array(z.string()).max(5),
  sentenceLength: z.string(),
  emojiPolicy: z.string(),
  vocabulary: z.array(z.string()).max(6),
  taboo: z.array(z.string()).max(6),
});


 
export const toneGenerationSchema = toneProfileSchema.extend({
  audience: z.string(),
  styleVocabulary: z.string(),
});
export type ToneGeneration = z.infer<typeof toneGenerationSchema>;
export type VoiceState = 'ready' | 'pending' | 'failed' | 'insufficient';

export interface VoiceStateRow {
  source?: unknown;
  profile_json?: unknown;
  active_operation_id?: unknown;
  x_voice_last_terminal?: unknown;
  x_voice_last_code?: unknown;
}

/** Active work wins over a retained profile; readiness always requires validated data. */
export function voiceStateFromRow(row: VoiceStateRow | null): VoiceState {
  if (row?.active_operation_id) return 'pending';
  if (row?.source === 'detected' && toneProfileSchema.safeParse(row.profile_json).success) return 'ready';
  if (!row?.x_voice_last_terminal) return 'pending';
  if (row.x_voice_last_terminal === 'partial' && row.x_voice_last_code === 'insufficient_owner_posts') {
    return 'insufficient';
  }
  return 'failed';
}
export type ToneWriterResult = 'detected' | 'insufficient' | 'skipped' | 'deferred';
export type XVoiceSourceKind = 'auth_identity' | 'publishing_account';
export interface XVoiceSource {
  accountId: string;
  handle: string;
  sourceKind: XVoiceSourceKind;
}

type AttemptKind = 'initial' | 'refresh';
type TerminalStage = 'completed' | 'partial' | 'failed' | 'degraded' | 'canceled';

interface ClaimedAttempt {
  operationId: string;
  attemptKind: AttemptKind;
  attemptNumber: number;
  accountId: string;
  handle: string;
  sourceKind: XVoiceSourceKind;
}

interface ToneUsage {
  queryCount: number;
  xReads: number;
  xCostUsd: number;
  usablePosts: number;
  modelCalls: number;
  modelInputTokens: number | null;
  modelOutputTokens: number | null;
  modelCostUsd: number | null;
}

export interface ToneWriterDeps {
  createAdmin?: typeof createAdminSupabase;
  gateway?: Pick<typeof xGateway, 'searchPosts'>;
  generate?: (samples: string[], abortSignal: AbortSignal, replies: string[]) => Promise<ToneGeneration>;
  now?: () => Date;
  operationId?: () => string;
   
  readOwnPosts?: typeof listOwnPosts;
}


export function normalizeXHandle(value: string): string | null {
  const handle = value.trim().replace(/^@/, '').toLowerCase();
  return /^[a-z0-9_]{1,15}$/.test(handle) ? handle : null;
}

/** Compatibility extractor for the callback; authoritative account binding happens afterwards. */
export function xUsernameFromIdentity(user: {
  identities?: Array<{ provider?: unknown; last_sign_in_at?: unknown; identity_data?: unknown }> | null;
} | null | undefined): string | null {
  const identities = [...(user?.identities ?? [])].sort((a, b) => (
    Date.parse(String(b.last_sign_in_at ?? '')) - Date.parse(String(a.last_sign_in_at ?? ''))
  ));
  for (const identity of identities) {
    if (identity.provider !== 'x' || !identity.identity_data || typeof identity.identity_data !== 'object') continue;
    const data = identity.identity_data as Record<string, unknown>;
    for (const key of ['user_name', 'username', 'preferred_username']) {
      if (typeof data[key] === 'string') return normalizeXHandle(data[key]);
    }
  }
  return null;
}

function claimRow(value: unknown): Record<string, unknown> | null {
  const row = Array.isArray(value) ? value[0] : value;
  return row && typeof row === 'object' ? row as Record<string, unknown> : null;
}

function parseClaim(value: unknown, fallbackOperationId: string): ClaimedAttempt | null {
  const row = claimRow(value);
  if (!row) return null;
  const operationId = typeof row.operation_id === 'string' ? row.operation_id : fallbackOperationId;
  const attemptKind = row.attempt_kind;
  const attemptNumber = row.attempt_number;
  const accountId = row.account_id;
  const handle = row.handle;
  const sourceKind = row.source_kind;
  if (
    (attemptKind !== 'initial' && attemptKind !== 'refresh')
    || typeof attemptNumber !== 'number'
    || typeof accountId !== 'string'
    || typeof handle !== 'string'
    || (sourceKind !== 'auth_identity' && sourceKind !== 'publishing_account')
  ) return null;
  return { operationId, attemptKind, attemptNumber, accountId, handle, sourceKind };
}

function promptFor(samples: readonly string[], replies: readonly string[] = []): string {
  return [
    'Infer only the observed writing style from these public X posts by one verified owner.',
    'Never copy topics, claims, identities, URLs, or facts from the posts.',
    'Never infer nationality, region, habits or any other personal trait from a single post or reply; state only patterns that recur across several items.',
    'Return concise traits, sentence rhythm, emoji habits, characteristic vocabulary, and habits to avoid.',
    `Also return "audience": up to ${STYLE_AUDIENCE_MAX_CHARS} characters of plain prose addressed to the owner as "You",`
      + ' describing the people these posts speak to and what they engage with.',
    `And "styleVocabulary": up to ${STYLE_VOCABULARY_PROSE_CHARS} characters of plain prose addressed to the owner as "You",`
      + ' describing their tone, sentence structure, formatting habits and signature words or phrases.',
    'The audience and styleVocabulary prose must contain no number, percentage, count or measured figure: the measured figures are added separately, from the author\'s own text.',
    ...samples.map((sample, index) => `POST ${index + 1}:\n${sample}`),
    ...(replies.length > 0
      ? [`The following ${replies.length} items are REPLIES the owner wrote to other accounts: conversational voice evidence, not posts.`,
        ...replies.map((reply, index) => `REPLY ${index + 1}:\n${reply}`)]
      : []),
  ].join('\n\n');
}

/** Code-point clamp to the DB check; an empty prose is not a generated value. */
function clampProse(value: string, max: number): string | null {
  const text = Array.from(value.trim()).slice(0, max).join('').trim();
  return text || null;
}

/** One candidate of the Style Guide sample: an owner post (original or quote) or a reply, `at` its time (newest first). */
export interface StyleSample {
  kind: 'post' | 'reply';
  text: string;
  at: number;
}



export function styleSelection(samples: readonly StyleSample[]): { posts: string[]; replies: string[] } {
  const ordered = [...samples].sort((a, b) => b.at - a.at);
  const candidates = [
    ...ordered.filter((sample) => sample.kind === 'post' && sample.text.trim().length >= STYLE_MIN_POST_CHARS).slice(0, STYLE_POST_SAMPLE_CAP),
    ...ordered.filter((sample) => sample.kind === 'reply' && sample.text.trim().length > 0).slice(0, STYLE_GUIDE_QUOTA.replies),
  ].sort((a, b) => b.at - a.at);
  let posts: string[] = [];
  let replies: string[] = [];
  for (const candidate of candidates) {
    const text = candidate.text.trim();
    const nextPosts = candidate.kind === 'post' ? [...posts, text] : posts;
    const nextReplies = candidate.kind === 'reply' ? [...replies, text] : replies;
    if (Buffer.byteLength(effectiveObjectPrompt(toneGenerationSchema, promptFor(nextPosts, nextReplies)), 'utf8') <= MAX_TONE_INPUT_BYTES) {
      posts = nextPosts;
      replies = nextReplies;
    }
  }
  return { posts, replies };
}

/** The stored owner rows as Style Guide samples: originals and quotes are posts, replies are replies. */
function storedSamples(rows: readonly OwnPost[]): StyleSample[] {
  return rows.map((post): StyleSample => ({ kind: post.kind === 'reply' ? 'reply' : 'post', text: post.text, at: Date.parse(post.createdAt) }));
}

/** The owner's stored Style Guide samples from ONE snapshot (no provider call), bounded by `until`. Throws on a failed read. */
async function readStyleSamples(scope: XAnalyticsScope, read: typeof listOwnPosts, until: number): Promise<StyleSample[]> {
  const walk = await styleWalk(read, scope, until);
  return walk ? storedSamples(walk.rows) : [];
}

 
async function readStoredStyleSamples(scope: XAnalyticsScope, read: typeof listOwnPosts = listOwnPosts): Promise<StyleSample[]> {
  try {
    return await readStyleSamples(scope, read, Date.now() + TONE_LOOKUP_DEADLINE_MS);
  } catch {
    return [];
  }
}


async function generateProfile(
  samples: string[],
  replies: string[],
  abortSignal: AbortSignal,
  onRungAttempt: (attempt: RungAttempt) => void,
  workspaceId: string,
): Promise<ToneGeneration> {
  return generateObjectWithLadder({
    schema: toneGenerationSchema,
    prompt: promptFor(samples, replies),
    ladder: TONE_LADDER,
    maxOutputTokens: MAX_TONE_OUTPUT_TOKENS,
    abortSignal,
    perRungTimeoutMs: TONE_ATTEMPT_DEADLINE_MS,
    onRungAttempt,
    spend: { feature: 'tone_profile', userId: null, workspaceId },
  });
}

function terminalPayload(
  claim: ClaimedAttempt,
  workspaceId: string,
  elapsedMs: number,
  usage: ToneUsage,
  winner: { model: string; provider: string } | null,
  code: string,
) {
  return {
    operationId: claim.operationId,
    workspaceId,
    sourceAccount: redactXAccountId(claim.accountId),
    sourceKind: claim.sourceKind,
    attemptKind: claim.attemptKind,
    attemptNumber: claim.attemptNumber,
    elapsedMs: Math.max(0, Math.round(elapsedMs)),
    ...usage,
    // The model that actually answered (null when no attempt produced a profile).
    model: winner?.model ?? null,
    provider: winner?.provider ?? null,
    modelCostCeilingUsd: TONE_MODEL_COST_CEILING_USD,
    code,
  };
}

/**
 * Claim and execute at most one budgeted tone attempt. PostgreSQL owns both the initial three-attempt
 * fence and the monthly refresh fence; a declined claim performs zero provider or model work.
 * `regenerate` is the explicit Context Re-generate: PostgreSQL bypasses the monthly fence (one manual
 * claim per 24 hours) and replaces user-edited Style Guide fields only when `overwrite` is true.
 */
export async function prepareToneProfileFromX(
  args: { workspaceId: string; userId?: string; regenerate?: { overwrite: boolean } },
  deps: ToneWriterDeps = {},
): Promise<{ run: () => Promise<ToneWriterResult> } | 'skipped' | 'deferred'> {
  const admin = (deps.createAdmin ?? createAdminSupabase)();
  // The automatic and connection-retry attempts share a scarce fence. Recheck the binding after any window wait.
  if (!args.regenerate && isSelfHostOriginPair()) {
    if (!generalAiReady()) return 'skipped';
    const { data, error } = await admin.from('tone_profiles').select('x_voice_account_id')
      .eq('workspace_id', args.workspaceId).maybeSingle();
    if (error || !data?.x_voice_account_id || !await canStartXRead({ ...args, xAccountId: data.x_voice_account_id }, admin)) return 'skipped';
  }
  const now = (deps.now ?? (() => new Date()))();
  const requestedOperationId = (deps.operationId ?? randomUUID)();
  const startedAt = performance.now();
  const emptyUsage: ToneUsage = {
    queryCount: 0,
    xReads: 0,
    xCostUsd: 0,
    usablePosts: 0,
    modelCalls: 0,
    modelInputTokens: null,
    modelOutputTokens: null,
    modelCostUsd: null,
  };

  let claimData: unknown;
  let claimError: unknown;
  try {
    const claimResult = await admin.rpc('claim_x_voice_tone_attempt', {
      p_workspace_id: args.workspaceId,
      p_operation_id: requestedOperationId,
      p_now: now.toISOString(),
      ...(args.regenerate ? { p_manual: true, p_overwrite: args.regenerate.overwrite } : {}),
    });
    claimData = claimResult.data;
    claimError = claimResult.error;
  } catch {
    claimError = true;
  }
  if (claimError) {
    logEvent('tone-profile', 'failed', {
      operationId: requestedOperationId,
      workspaceId: args.workspaceId,
      elapsedMs: Math.round(performance.now() - startedAt),
      ...emptyUsage,
      code: 'attempt_claim_failed',
    });
    return 'deferred';
  }
  const claim = parseClaim(claimData, requestedOperationId);
  if (!claim) return 'skipped';

  return { run: async () => {
  logEvent('tone-profile', 'started', {
    operationId: claim.operationId,
    workspaceId: args.workspaceId,
    sourceAccount: redactXAccountId(claim.accountId),
    sourceKind: claim.sourceKind,
    attemptKind: claim.attemptKind,
    attemptNumber: claim.attemptNumber,
  });

  const usage: ToneUsage = { ...emptyUsage };
  let winner: { model: string; provider: string } | null = null;
  const controller = new AbortController();
  let terminalPromise: Promise<boolean> | null = null;
  const finish = async (
    stage: TerminalStage,
    code: string,
    generated: ToneGeneration | null,
  ): Promise<boolean> => {
    if (terminalPromise) {
      await terminalPromise;
      return false;
    }
    terminalPromise = (async () => {
      const retryAfter = claim.attemptKind === 'initial' && stage !== 'completed'
        ? new Date(now.getTime() + INITIAL_RETRY_DELAY_MS).toISOString()
        : null;
      let data: unknown = null;
      let error: unknown = null;
      try {
        const { audience, styleVocabulary, ...profile } = generated ?? { audience: '', styleVocabulary: '' };
        const completion = await admin.rpc('complete_x_voice_tone_attempt', {
          p_workspace_id: args.workspaceId,
          p_operation_id: claim.operationId,
          p_outcome: stage,
          p_code: code,
          p_profile_json: generated ? profile : null,
          p_retry_after: retryAfter,
          p_usage_json: usage,
          p_completed_at: (deps.now ?? (() => new Date()))().toISOString(),
          p_audience: clampProse(audience, STYLE_AUDIENCE_MAX_CHARS),
          p_style_vocabulary: clampProse(styleVocabulary, STYLE_VOCABULARY_MAX_CHARS),
        });
        data = completion.data;
        error = completion.error;
      } catch {
        error = true;
      }
      const writeFailed = Boolean(error) || data !== true;
      const terminalStage: TerminalStage = writeFailed ? 'failed' : stage;
      const terminalCode = writeFailed ? 'attempt_write_failed' : code;
      logEvent('tone-profile', terminalStage, terminalPayload(
        claim,
        args.workspaceId,
        performance.now() - startedAt,
        usage,
        winner,
        terminalCode,
      ));
      if (!writeFailed && (terminalStage === 'completed' || code === 'insufficient_owner_posts')) {
        void trackToneDetected(admin, args.workspaceId, { sources: usage.usablePosts, insufficient: terminalStage !== 'completed' });
      }
      return !writeFailed;
    })();
    return terminalPromise;
  };

  // Two deadlines, one at a time: the X lookup gets TONE_LOOKUP_DEADLINE_MS; once samples exist
  // the model walk gets its own TONE_MODEL_DEADLINE_MS, so a slow lookup never eats the fallback.
  let resolveDeadline: (result: ToneWriterResult) => void = () => {};
  const deadlineHit = new Promise<ToneWriterResult>((resolve) => { resolveDeadline = resolve; });
  let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
  const armDeadline = (ms: number) => {
    clearTimeout(deadlineTimer);
    deadlineTimer = setTimeout(() => {
      controller.abort();
      void finish('canceled', 'attempt_deadline', null).then(() => resolveDeadline('deferred'));
    }, ms);
  };
  armDeadline(TONE_LOOKUP_DEADLINE_MS);
  const operation = (async (): Promise<ToneWriterResult> => {
    try {
      const handle = normalizeXHandle(claim.handle);
      if (!handle) {
        await finish('failed', 'invalid_bound_handle', null);
        return 'deferred';
      }
      // Every router attempt (primary, retry, fallback) is a billed call: count and cost them all.
      const onRungAttempt = (attempt: RungAttempt) => {
        usage.modelCalls += 1;
        const input = attempt.totalInputTokens ?? attempt.inputTokens;
        // outputTokens includes reasoning; totalOutputTokens is provider-native text only.
        const output = attempt.outputTokens;
        if (input !== null) usage.modelInputTokens = (usage.modelInputTokens ?? 0) + input;
        if (output !== null) usage.modelOutputTokens = (usage.modelOutputTokens ?? 0) + output;
        if (input !== null && output !== null) {
          const cost = estimatedLlmCostUsd(attempt.modelId, input, output, now, attempt.cachedTokens ?? 0);
          if (cost !== null) usage.modelCostUsd = Number(((usage.modelCostUsd ?? 0) + cost).toFixed(6));
        }
        if (!attempt.errorCategory && !attempt.errorName) {
          winner = { model: attempt.modelId, provider: attempt.provider ?? 'google' };
        }
      };
      // `samples` and `replies` are the styleSelection output: the model receives exactly the selection the attempt counted.
      const generateFrom = async (samples: string[], replies: string[] = []): Promise<ToneWriterResult> => {
        usage.usablePosts = samples.length;
        armDeadline(TONE_MODEL_DEADLINE_MS);
        let profile: ToneGeneration;
        if (deps.generate) {
          usage.modelCalls = 1;
          profile = await deps.generate(samples, controller.signal, replies);
        } else {
          profile = await generateProfile(samples, replies, controller.signal, onRungAttempt, args.workspaceId);
        }
        if (controller.signal.aborted) throw new DOMException('aborted', 'AbortError');
         
         
        profile = { ...profile, styleVocabulary: composeStyleVocabulary(profile.styleVocabulary, measuredStyleParagraphs(samples, replies.slice(0, MAX_TONE_POSTS)), STYLE_VOCABULARY_MAX_CHARS) ?? '' };
        return await finish('completed', 'tone_detected', profile) ? 'detected' : 'deferred';
      };
       
      const stored = await readStoredStyleSamples({ workspaceId: args.workspaceId, xUserId: claim.accountId }, deps.readOwnPosts);
      if (controller.signal.aborted) throw new DOMException('aborted', 'AbortError');
      const sent = styleSelection(stored);
      if (sent.posts.length >= MIN_TONE_SAMPLES) {
        return await generateFrom(sent.posts, sent.replies);
      }
       
      // bound every billed wire attempt, retries included, to one 50-credit call per page.
      usage.queryCount = 1;
      const result = await (deps.gateway ?? xGateway).searchPosts({
        query: { from: handle, excludeRetweets: true, excludeReplies: true },
        cap: MAX_TONE_POSTS,
        scope: { feature: 'author_tone', workspaceId: args.workspaceId, xAccountId: claim.accountId, maxAttempts: 1,
          scopeId: claim.operationId, signal: controller.signal, deadlineAtMs: Date.now() + TONE_LOOKUP_DEADLINE_MS },
      });
      usage.xReads = result.ok ? result.count : result.reads ?? 0;
      usage.xCostUsd = (result.estimatedCredits ?? 0) * X_CREDIT_ESTIMATE_USD;
      if (controller.signal.aborted) throw new DOMException('aborted', 'AbortError');
      if (!result.ok) {
        await finish('degraded', 'x_query_degraded', null);
        return 'deferred';
      }

      const samples = styleSelection(result.posts
        .filter((post) => post.authorId === claim.accountId)
        .map((post, index): StyleSample => ({ kind: 'post', text: post.text, at: -index }))).posts;
      usage.usablePosts = samples.length;
      if (samples.length < MIN_TONE_SAMPLES) {
        return await finish('partial', 'insufficient_owner_posts', null) ? 'insufficient' : 'deferred';
      }
      return await generateFrom(samples);
    } catch (error) {
      const code = error instanceof DOMException && ['AbortError', 'TimeoutError'].includes(error.name)
        ? 'attempt_deadline'
        : 'model_or_query_failed';
      await finish(code === 'attempt_deadline' ? 'canceled' : 'failed', code, null);
      return 'deferred';
    }
  })();

  void operation.finally(() => clearTimeout(deadlineTimer));
  return Promise.race([operation, deadlineHit]);
  } };
}



async function awaitStyleSamples(workspaceId: string, deps: ToneWriterDeps): Promise<'stored' | 'unbound' | 'expired' | 'blocked'> {
  const deadline = Date.now() + OWN_POST_WINDOW_WAIT_MS;
  try {
    const admin = (deps.createAdmin ?? createAdminSupabase)();
    const profile = await raced(admin.from('tone_profiles').select('x_voice_account_id')
      .eq('workspace_id', workspaceId).maybeSingle(), deadline);
    if (isExpired(profile) || profile.error) return 'expired';
    const accountId = profile.data?.x_voice_account_id;
    if (typeof accountId !== 'string') return 'unbound';
    if (!await canStartMixedJob({ workspaceId, xAccountId: accountId }, admin)) return 'blocked';
    // Resolves true when the marker is stored; false on expiry, a failed read or the deadline (each ends the wait).
    const windowStored = (async (): Promise<boolean> => {
      while (Date.now() < deadline) {
        const coverage = await raced(admin.from('x_collection_coverage').select('last_success_28_at')
          .eq('workspace_id', workspaceId).eq('x_user_id', accountId).eq('job', 'window').eq('range_key', '').maybeSingle(), deadline);
        if (isExpired(coverage) || coverage.error) return false;
        if (coverage.data?.last_success_28_at) return true;
        await new Promise<void>((resolve) => setTimeout(resolve, Math.min(OWN_POST_WINDOW_POLL_MS, Math.max(0, deadline - Date.now()))));
      }
      return false;
    })();
    return (await windowStored) ? 'stored' : 'expired';
  } catch {
    return 'expired';
  }
}

/** Background callers wait for the stored window first; the connect and manual paths call prepareToneProfileFromX and never wait. */
export async function writeToneProfileFromX(
  args: { workspaceId: string },
  deps: ToneWriterDeps = {},
): Promise<ToneWriterResult> {
  if (!generalAiReady()) return 'skipped';
  const wait = await awaitStyleSamples(args.workspaceId, deps);
  if (wait === 'blocked') return 'skipped';
  if (wait === 'expired') {
    logWarn('tone-profile', 'corpus_wait_timeout', { workspaceId: args.workspaceId, waitMs: OWN_POST_WINDOW_WAIT_MS });
  }
  const attempt = await prepareToneProfileFromX(args, deps);
  return typeof attempt === 'string' ? attempt : attempt.run();
}

/** The first authenticated visit calls this; the PostgreSQL claim decides initial retry vs day-30 refresh. */
export async function maintainXVoiceOnAuthenticatedVisit(
  workspaceId: string,
  deps: ToneWriterDeps = {},
): Promise<ToneWriterResult> {
  return writeToneProfileFromX({ workspaceId }, deps);
}

