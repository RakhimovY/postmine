import 'server-only';




import type { SupabaseClient } from '@supabase/supabase-js';
import { readAiContext, resolveAiContextScope } from '@/lib/ai-context/context';
import { AiContextUnavailableError, type AiContext } from '@/lib/ai-context/types';
import { readAiAdmissionContext } from '@/lib/ai-credits/entitlements';
import { createAiCreditLedger } from '@/lib/ai-credits/ledger';
import { AI_ACTION_PRICES, quoteAiAction } from '@/lib/ai-credits/quote';
import { recordComposerProviderCalls, releaseComposerReservation, reserveComposerGeneration } from '@/lib/composer/charging';
import { composerModelPayloadFingerprint, type ComposerModelDescriptor } from '@/lib/composer/one-call';
import { COMPOSER_GENERATION_LEASE_MS } from '@/lib/composer/quota';
import { logError, logEvent, logWarn } from '@/lib/log';
import { pickSamples } from '@/lib/post-library/pick';
import { POST_LIBRARY_NICHES, type PostLibraryNiche } from '@/lib/post-library/niches';
import { createAdminSupabase } from '@/lib/services/supabase';
import { compactWhitespace } from '@/lib/services/html-text';
import { trackServer } from '@/lib/analytics-server';
import { xGateway } from '@/lib/x-gateway';
import { isSelfHostOriginPair } from '@/lib/csp';
import { canStartXRead, generalAiReady } from '@/lib/selfhost-jobs';
import type { XPost } from '@/lib/x-gateway/types';
import type { StudioAbout, StudioAuthor, StudioAuthorSkip, StudioRun, StudioShape } from './contract';
import { AUTHOR_WINDOW_DAYS, type Candidate, type PoolRow, pickNextBanger } from './authors';
import { FILTER_CALLS_PER_INVOCATION, filterSources } from './author-filter';
import { refreshAuthors } from './author-pool';
import { resolveStudioDay } from './day';
import { generateStudioPost, StudioPostError, type StudioPostInput, type StudioPostResult, type StudioSample } from './generate';
import { claimFirstRun, connectedXAccount, finishRun, markAuthorPosts, markDeepRead, nextBillingAttempt, readAuthorPool,
  readWriterProgress, recordWriterPost, renewRun, type StudioRunRow } from './repo';

/** One invocation's budget; the route and cron stay under their 300 s maxDuration. */
export const RUN_BUDGET_MS = 240_000;
 
export const MAX_POST_ATTEMPTS = 3;
/** The post text ceiling the ledger commits against (the generator's own output limit). */
const POST_TEXT_CEILING = 2000;
/** Top posts read per popular sample: the best by likes is the shape sample. */
const TOP_POST_CAP = 20;

export const RUN_COLUMNS = 'id, user_id, writer_id, kind, status, posts_target, posts_done, credits, free, error_code, '
  + 'lease_until, lease_token, started_at, finished_at, authors_refreshed, author_skips, deep_read';
export const RUN_WRITER_COLUMNS = 'id, workspace_id, user_id, name, about, product_id, topic, shape, keywords, deleted_at, authors';

export type RunWriter = {
  id: string; workspace_id: string; user_id: string; name: string; about: StudioAbout; product_id: string | null; topic: string | null;
  shape: StudioShape; keywords: string[]; deleted_at: string | null; authors: StudioAuthor[] | null;
};
export type RunOutcome = 'finished' | 'paused' | 'lost';

type Admin = SupabaseClient;

/** The writer's niche labels that the shared library is classified into (others are ignored; the global pool still serves). */
const isLibraryNiche = (niche: string): niche is PostLibraryNiche => (POST_LIBRARY_NICHES as readonly string[]).includes(niche);

/** Thrown inside a paid post when the account cannot pay; the run stops and keeps the posts already made. */
class InsufficientCredits extends Error {
  constructor() { super('insufficient_credits'); this.name = 'InsufficientCredits'; }
}

export function toStudioRun(row: StudioRunRow, writerName: string | null): StudioRun {
  return {
    id: row.id, writerId: row.writer_id, writerName, kind: row.kind, status: row.status, postsTarget: row.posts_target,
    postsDone: row.posts_done, credits: row.credits, free: row.free, errorCode: row.error_code,
    authorSkips: row.author_skips, startedAt: row.started_at, finishedAt: row.finished_at,
  };
}

/**
 * One paid post. Reserve + startRequest happen before the model call (beforeRequest); the text is persisted by `persist`
 * before the credits settle. A lost lease or a failed write releases the reservation and settles nothing ('lost').
 */
export async function chargedPost(
  ctx: { userId: string; requestId: string; policyVersion: string },
  input: Omit<StudioPostInput, 'beforeRequest'>,
  persist: (text: string) => Promise<boolean>,
): Promise<'saved' | 'lost'> {
  const ledger = createAiCreditLedger(createAdminSupabase());
  const { userId: accountId, requestId } = ctx;
  let started = null as { requestStartId: string; payloadFingerprint: string } | null;
  let refused = false;
  const beforeRequest = async (descriptor: ComposerModelDescriptor) => {
    if (started) return;
    const payloadFingerprint = composerModelPayloadFingerprint(descriptor);
    let reserved = false;
    try {
      const quoted = quoteAiAction({ operation: 'post_generate', policyVersion: ctx.policyVersion, payloadFingerprint });
      if (!quoted.ok) throw new Error('policy_unresolved');
      const reservation = await reserveComposerGeneration({
        accountId, requestId, quote: quoted.value, leaseExpiresAt: new Date(Date.now() + COMPOSER_GENERATION_LEASE_MS),
      });
      if (reservation.status !== 'reserved') throw new Error('admission_refused');
      reserved = true;
      const begun = await ledger.startRequest({ accountId }, { requestId, payloadFingerprint });
      if (!begun.ok || !begun.value.started) throw new Error('start_refused');
      started = { requestStartId: begun.value.requestStartId, payloadFingerprint };
    } catch (error) {
      refused = error instanceof Error && error.message === 'insufficient_balance';
      // A reservation held without a started request has nothing in flight: release it here.
      if (reserved && !started) {
        await releaseComposerReservation({ accountId, requestId, requestStartId: null, reason: 'provider_failed' })
          .catch(() => logWarn('post-studio', 'credit_release_failed', { requestId }));
      }
      throw error;
    }
  };
  let result: StudioPostResult;
  try {
    result = await generateStudioPost({ ...input, beforeRequest });
  } catch (error) {
    if (refused) throw new InsufficientCredits();
    if (started) {
      const telemetries = error instanceof StudioPostError ? error.telemetry : [];
      await recordComposerProviderCalls({ accountId, requestId, attempt: 1, telemetries, contributingTelemetryIndex: null })
        .catch(() => logWarn('post-studio', 'credit_call_record_failed', { requestId }));
      await releaseComposerReservation({ accountId, requestId, requestStartId: started.requestStartId, reason: 'provider_failed' })
        .catch(() => logWarn('post-studio', 'credit_release_failed', { requestId }));
    }
    throw error;
  }
  if (!started) throw new Error('studio_charge_not_started');
  const settle = started;
  const release = () => releaseComposerReservation({ accountId, requestId, requestStartId: settle.requestStartId, reason: 'result_uncommitted' })
    .catch(() => logWarn('post-studio', 'credit_release_failed', { requestId }));
  try {
    await recordComposerProviderCalls({ accountId, requestId, attempt: 1, telemetries: result.telemetry, contributingTelemetryIndex: null });
  } catch (error) {
    await release();
    throw error;
  }
  let saved: boolean;
  try {
    saved = await persist(result.text);
  } catch (error) {
    await release();
    throw error;
  }
  if (!saved) {
    await release();
    return 'lost';
  }
  const committed = await ledger.commitAiText({ accountId }, {
    requestId, text: result.text, allowedWeightedLength: POST_TEXT_CEILING,
    payloadFingerprint: settle.payloadFingerprint, storageFingerprint: null, modelFingerprint: null,
  });
  if (!committed.ok || committed.value.status !== 'finalized' || !committed.value.resultRef) {
    await release();
    throw new Error('result_commit_failed');
  }
  return 'saved';
}

/** Hosted Studio attributes spend to the social row. Local consent belongs to the external X identity. */
async function studioReadId(workspaceId: string, admin: Admin) {
  const account = await connectedXAccount(workspaceId, admin);
  return isSelfHostOriginPair() ? account?.xUserId : account?.id;
}

/** The popular shape's sample: the best-liked X post for the keyword, or null when X returns nothing usable. */
async function topPostFor(input: { runId: string; userId: string; workspaceId: string; keyword: string; admin: Admin }): Promise<XPost | null> {
  const xAccountId = await studioReadId(input.workspaceId, input.admin);
  if (!xAccountId) return null;
  const result = await xGateway.searchPosts({
    query: { terms: [input.keyword], excludeRetweets: true, excludeReplies: true }, cap: TOP_POST_CAP,
    scope: { feature: 'post_studio', workspaceId: input.workspaceId, userId: input.userId, xAccountId,
      scopeId: input.runId, maxAttempts: 1 },
  });
  if (!result.ok) {
    logWarn('post-studio', 'sample_x_failed', { runId: input.runId, keyword: input.keyword });
    return null;
  }
  logEvent('post-studio', 'sample_x', { runId: input.runId, count: result.count, estimatedCredits: result.estimatedCredits });
  if (result.posts.length === 0) return null;
  return result.posts.reduce((best, post) => ((post.metrics.like_count ?? 0) > (best.metrics.like_count ?? 0) ? post : best));
}

type Picked = { sample?: StudioSample; sampleId: string | null; keyword?: string; sourcePostId?: string; authorId?: string; isThread?: boolean };

/** The shape's sample for one post: liked = a library sample; popular = the run's keyword top X post, else a library sample; free = none. */
async function pickFor(input: {
  writer: RunWriter; runId: string; keyword: string | undefined; niches: readonly PostLibraryNiche[]; admin: Admin;
}): Promise<Picked | null> {
  const { writer, runId, keyword, niches, admin } = input;
  const userId = writer.user_id;
  if (writer.shape === 'free') return { sampleId: null };
  const library = async (sampleKeyword?: string): Promise<Picked | null> => {
    const [sample] = await pickSamples({ userId, niches, n: 1 });
    return sample ? { sample: { text: sample.text, skeleton: sample.skeleton ?? undefined }, sampleId: sample.id, keyword: sampleKeyword } : null;
  };
  if (writer.shape === 'liked') return library();
  if (keyword !== undefined) {
    const top = await topPostFor({ runId, userId, workspaceId: writer.workspace_id, keyword, admin });
    if (top) return { sample: { text: top.text }, sampleId: null, keyword };
  }
  return library(keyword);
}

/** Runs one claimed or created writer run. Resumes at posts_done; never throws (the run is finished or left running). */
export async function runWriterRun(run: StudioRunRow, writer: RunWriter): Promise<RunOutcome> {
  const started = Date.now();
  const admin = createAdminSupabase();
  const fence = { runId: run.id, leaseToken: run.lease_token };
  const finish = async (status: 'done' | 'failed', errorCode: string | null, skips?: StudioAuthorSkip[]): Promise<boolean> => {
    const finished = await finishRun({ ...fence, now: new Date(), status, errorCode, skips });
    // Only the fenced finish that landed is this run's outcome; a lost lease belongs to the runner that holds it.
    if (finished) void trackServer('post_studio_run', { userId: writer.user_id, props: { feature: 'post_studio', state: status, error_code: errorCode } });
    return finished;
  };
  const { user_id: userId, workspace_id: workspaceId } = writer;
  const trace = { runId: run.id, writerId: writer.id, shape: writer.shape, about: writer.about };
  try {
    if (writer.deleted_at) {
      await finish('failed', 'writer_deleted');
      return 'finished';
    }
    let context: AiContext;
    try {
      context = await readAiContext(await resolveAiContextScope(userId, workspaceId));
    } catch (error) {
      if (!(error instanceof AiContextUnavailableError)) throw error;
      await finish('failed', 'context_unavailable');
      return 'finished';
    }
    let aboutLabel = '';
    if (writer.about === 'topic') aboutLabel = writer.topic ?? '';
    if (writer.about === 'product') {
      const product = await admin.from('products').select('name, host').eq('id', writer.product_id ?? '').maybeSingle();
      if (product.error) throw new Error(`studio product read failed: ${product.error.message}`);
      if (!product.data) {
        await finish('failed', 'product_missing');
        return 'finished';
      }
      aboutLabel = product.data.name ?? product.data.host;
    }
    const day = await resolveStudioDay({ userId, workspaceId, projectId: null });
    if (!generalAiReady()) {
      await finish('failed', 'model_failed');
      return 'finished';
    }
    let xAccountId = '';
    if (writer.about === 'authors' && isSelfHostOriginPair()) {
      const readId = await studioReadId(workspaceId, admin);
      if (!readId || !await canStartXRead({ userId, workspaceId, xAccountId: readId }, admin)) {
        await finish('failed', 'x_not_connected');
        return 'finished';
      }
      xAccountId = readId;
    }
    // The first run is free: the claim marks this run free in the same transaction (studio_first_run_claim).
    let free = isSelfHostOriginPair() || run.free;
    if (!free && run.posts_done === 0 && await claimFirstRun({ userId, workspaceId, runId: run.id })) free = true;
    const policyVersion = free ? null : (await readAiAdmissionContext(admin, { accountId: userId })).policyVersion;
    // Niche hits: one keyword per run, round robin over this writer's runs (stable for a run's life: a writer runs one at a time).
    const priorRuns = await admin.from('studio_runs').select('id', { count: 'exact', head: true }).eq('writer_id', writer.id);
    if (priorRuns.error) throw new Error(`studio run count failed: ${priorRuns.error.message}`);
    const rotation = priorRuns.count ?? 0;
    const keyword = writer.keywords.length > 0 ? writer.keywords[rotation % writer.keywords.length] : undefined;
    const niches = context.sections.interests.niches.filter(isLibraryNiche);
    // Authors: the due authors are read before the first post of this invocation, then the pool is judged and picked from.
     
     
    let readSkips: StudioAuthorSkip[] = [];
    let budgetCode: string | null = null;
     
    let deepRead = run.deep_read;
    let filterFailed = false;
    const authors = writer.authors ?? [];
    const budgetLeft = () => Date.now() - started <= RUN_BUDGET_MS;
    if (writer.about === 'authors') {
      xAccountId ||= await studioReadId(workspaceId, admin) ?? '';
      if (!xAccountId) {
        await finish('failed', 'x_not_connected');
        return 'finished';
      }
      const refresh = await refreshAuthors({ run, writer: { ...writer, authors }, xAccountId, budgetLeft });
      if (refresh.state === 'paused') return 'paused';
      if (refresh.state === 'lost') return 'lost';
      if (refresh.state === 'failed') budgetCode = refresh.code;
      else readSkips = refresh.skipped;
    }
    // The filter's judge: one model call over a batch of unjudged sources; drops are rejected, the kept ones stamped, once each.
    const filterBudget = { calls: FILTER_CALLS_PER_INVOCATION };
    const judgeBatch = async (batch: Candidate[]): Promise<Candidate[]> => {
      let dropped: Candidate[];
      try {
        dropped = await filterSources({ candidates: batch, aiContext: context, spend: { feature: 'post_studio', userId, workspaceId } });
      } catch (error) {
        filterFailed = true;
        throw error;
      }
      const dropIds = new Set(dropped.map((candidate) => candidate.postId));
      const now = new Date();
      await markAuthorPosts({ writerId: writer.id, postIds: [...dropIds], now, mark: 'rejected_at' });
      await markAuthorPosts({ writerId: writer.id, postIds: batch.map((candidate) => candidate.postId).filter((id) => !dropIds.has(id)),
        now, mark: 'kept_at' });
      return dropped;
    };
    // One post per pass: an Authors near-copy burns its source and the same post index takes the next banger.
    let index = run.posts_done;
    const progress = index > 0
      ? await readWriterProgress({ runId: run.id, writerId: writer.about === 'authors' ? writer.id : null }, admin)
      : { texts: new Set<string>(), after: null };
    const readPool = () => readAuthorPool({ writerId: writer.id, since: new Date(Date.now() - AUTHOR_WINDOW_DAYS * 86_400_000) });
    posts: while (index < run.posts_target) {
      if (Date.now() - started > RUN_BUDGET_MS) {
        logEvent('post-studio', 'run_paused', { ...trace, postsDone: index, durationMs: Date.now() - started });
        return 'paused';
      }
      if (!(await renewRun({ ...fence, now: new Date() }))) return 'lost';
      const postStarted = Date.now();
      let picked: Picked;
      if (writer.about === 'authors') {
        // The walk over the pool; null when the judge failed (its batch stays unjudged: the run pauses, the next pass judges it).
        const walk = async (rows: PoolRow[]): Promise<Awaited<ReturnType<typeof pickNextBanger>> | null> => {
          try {
            return await pickNextBanger({ rows, authors, now: new Date(), after: progress.after, batchSize: 3 * run.posts_target,
              budget: filterBudget, judge: judgeBatch });
          } catch (error) {
            if (!filterFailed) throw error;
            return null;
          }
        };
        let pool = await readPool();
        let ranked = await walk(pool);
         
        // the pool is walked once more. A walk the filter budget held is a pause, not a shortfall, so no deep read then.
        if (ranked !== null && ranked.next === null && !ranked.held && !deepRead) {
          const deep = await refreshAuthors({ run, writer: { ...writer, authors }, xAccountId, budgetLeft, deep: true });
          if (deep.state === 'lost' || !(await markDeepRead({ runId: run.id, leaseToken: run.lease_token }))) return 'lost';
          deepRead = true;
           
          if (deep.state === 'failed') budgetCode = deep.code;
          logEvent('post-studio', 'author_deep_read', { ...trace, postsDone: index, result: deep.state });
          pool = await readPool();
          ranked = await walk(pool);
        }
        if (ranked === null) {
          logWarn('post-studio', 'filter_failed', { ...trace, postsDone: index });
          return 'paused';
        }
        const top = ranked.next;
        if (!top) {
          // The filter's budget ran out while unjudged sources remain: the next invocation (the cron) judges them.
          if (ranked.held) {
            logEvent('post-studio', 'run_paused', { ...trace, postsDone: index, reason: 'filter_budget', durationMs: Date.now() - started });
            return 'paused';
          }
          if (budgetCode) {
            await finish('failed', budgetCode);
            return 'finished';
          }
          const skips = [...readSkips, ...ranked.skipped.map((skip) => ({ ...skip, handle: authors.find((a) => a.userId === skip.userId)?.handle ?? '' }))];
          await finish('done', 'not_enough_author_posts', skips);
          logEvent('post-studio', 'run_not_enough', { ...trace, postsDone: index, durationMs: Date.now() - started });
          return 'finished';
        }
        picked = { sample: { text: top.text }, sampleId: null, sourcePostId: top.postId, authorId: top.authorId, isThread: top.isThread };
      } else {
        const found = await pickFor({ writer, runId: run.id, keyword, niches, admin });
        if (!found) {
          await finish('failed', 'no_sample');
          return 'finished';
        }
        picked = found;
      }
      const input = {
        aiContext: context, about: writer.about, aboutLabel, shape: writer.shape, sample: picked.sample, keyword: picked.keyword,
        isThread: picked.isThread, savedTexts: progress.texts, spend: { feature: 'post_studio' as const, userId, workspaceId },
      };
      const save = async (text: string, credits: number) => {
        const written = await recordWriterPost({
          ...fence, now: new Date(), credits,
          post: { text, sample_id: picked.sampleId, local_day: day.today, source_post_id: picked.sourcePostId ?? null },
        });
        if (written) {
          progress.texts.add(compactWhitespace(text));
          progress.after = picked.authorId ?? null;
        }
        return written;
      };
      // An Authors charge is named by its source and its attempt: `<run>:<index>:<source>:<attempt>`. A released id is terminal in
      // the ledger, so every paid attempt takes the run's next attempt number (persisted: a resume continues the count). Other
       
      let saved: boolean | null = null;
      for (let attempt = 1; saved === null; attempt++) {
        let requestId = `${run.id}:${index}`;
        if (!free && picked.sourcePostId) {
          const billingAttempt = await nextBillingAttempt({ runId: run.id, leaseToken: run.lease_token });
          if (billingAttempt === null) return 'lost';
          requestId = `${run.id}:${index}:${picked.sourcePostId}:${billingAttempt}`;
        }
        try {
          saved = free
            ? await save((await generateStudioPost(input)).text, 0)
            : (await chargedPost({ userId, requestId, policyVersion: policyVersion! }, input,
              (text) => save(text, AI_ACTION_PRICES.postGenerate))) === 'saved';
        } catch (error) {
          if (error instanceof InsufficientCredits) {
            await finish('done', 'insufficient_credits');
            logEvent('post-studio', 'run_out_of_credits', { ...trace, postsDone: index });
            return 'finished';
          }
          if (error instanceof StudioPostError && error.reason === 'model_failed' && picked.sourcePostId && attempt < MAX_POST_ATTEMPTS) {
            logWarn('post-studio', 'source_retry', { ...trace, postsDone: index, attempt });
            continue;
          }
          if (error instanceof StudioPostError && error.reason === 'quality_rejected' && picked.sourcePostId) {
             
            await markAuthorPosts({ writerId: writer.id, postIds: [picked.sourcePostId], now: new Date(), mark: 'rejected_at' });
            logWarn('post-studio', 'source_rejected', { ...trace, postsDone: index });
            continue posts;
          }
          if (error instanceof StudioPostError) {
            await finish('failed', error.reason);
            logWarn('post-studio', 'run_post_failed', { ...trace, postsDone: index, reason: error.reason });
            return 'finished';
          }
          throw error;
        }
      }
      if (!saved) return 'lost';
      logEvent('post-studio', 'run_post', {
        ...trace, postsDone: index + 1, free, credits: free ? 0 : AI_ACTION_PRICES.postGenerate,
        source: picked.sourcePostId ? 'author' : picked.sampleId ? 'library' : picked.sample ? 'x' : 'none', durationMs: Date.now() - postStarted,
      });
      index++;
    }
    await finish('done', null, readSkips.length > 0 ? readSkips : undefined);
    logEvent('post-studio', 'run_finished', { ...trace, postsDone: run.posts_target, free, durationMs: Date.now() - started });
    return 'finished';
  } catch (error) {
    logError('post-studio', 'run_failed', error, trace);
    await finish('failed', 'run_error').catch(() => undefined);
    return 'finished';
  }
}
