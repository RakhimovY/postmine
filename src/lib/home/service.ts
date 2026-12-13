import 'server-only';

import { randomUUID } from 'node:crypto';
import { after } from 'next/server';
import { z } from 'zod';
import type { SupabaseClient } from '@supabase/supabase-js';
import { createAdminSupabase } from '@/lib/services/supabase';
import { pickZone } from '@/lib/post-studio/day';
import { selectAuthorRows, type AuthorRow, type RepliesScope } from '@/lib/replies/store';
import type { AiContext } from '@/lib/ai-context/types';
import { readHomeAiContext } from './context';
import { resolveActiveProject } from '@/lib/projects/active-server';
import type { ResolvedProject } from '@/lib/projects/resolve';
import { readQueueSchedule } from '@/lib/queue/schedule-service';
import { createXGateway } from '@/lib/x-gateway';
import { isSelfHostOriginPair } from '@/lib/csp';
import { canStartMixedJob, canStartXRead } from '@/lib/selfhost-jobs';
import { scheduleFirstXRead } from '@/lib/selfhost-x-first-run';
import { defaultFeedsEmbedders } from '@/lib/feeds/relevance';
import { homeDiscoveryExclusions } from '@/lib/feeds/discovery-cache';
import { getEntry } from '@/lib/composer-drafts/service';
import { afterTask } from '@/lib/telemetry/after-task';
import { homeCardCommandSchema, homeEnterCommandSchema, homeIdSchema, homePrepareCommandSchema, timeZoneHintSchema,
  internalSourceStepSchema, type HomeCardCommand, type HomeEnterCommand, type HomePrepareCommand, type HomeView,
  type HomeSourceStepAddress, type InternalCandidate, type SourcePage } from './contract';
import { awaitHomeMentionsPrewarm, mentionsSourceAdapter, startHomeMentionsPrewarm } from './mentions';
import { createNicheSourceAdapter, evaluateNicheTopics } from './niche';
import { createLeadSourceAdapter } from './lead';
import { prepareHomeCandidate, readHomePreparation } from './preparation';
import { admitHomeEntry, admitHomeRetryInvocation, createHomeInvocationStore, homeRpc, homeScopeArgs,
  HomeStorageError, isFirstHomeAttempt, listHandledPostIds, reauthorizeHomeScope, reconcileOwnSourceStep, reconcileSourceOperation,
  type HomeOwnedInvocationContext } from './store';
import { parseHomeSnapshot, projectHomeSnapshot, withHomeIdentities, type HomeSnapshot } from './projection';

async function snapshot(scope: RepliesScope, admin: SupabaseClient): Promise<HomeSnapshot | null> {
  return parseHomeSnapshot(await homeRpc(admin, 'home_read_public', homeScopeArgs(scope)), scope);
}

/** Cache-only projection for every card kind; a page read never spends an X lookup. */
async function present(scope: RepliesScope, admin: SupabaseClient, source: HomeSnapshot | null, readiness?: HomeView['readiness']): Promise<HomeView> {
  const view = projectHomeSnapshot(source, readiness);
  const ids = view.cards.flatMap((card) => card.post.author.id ? [card.post.author.id] : []);
  let authors = new Map<string, AuthorRow>();
  if (ids.length > 0) {
    try { authors = await selectAuthorRows(admin, scope, ids); }
    catch { /* Keep usable snapshot authors; the next projection re-reads the cache. */ }
  }
  return withHomeIdentities(view, authors);
}

/** Strictly read-only. No lifecycle helper, source factory or recovery-capable SDK reader. */
export async function readHomeView(scope: RepliesScope, admin = createAdminSupabase()): Promise<HomeView> {
  await reauthorizeHomeScope(admin, scope);
  return present(scope, admin, await snapshot(scope, admin));
}

type HomeEntryPreferences = { projectId: string | null; zone: string | null };

async function entryPreferences(scope: RepliesScope, admin: SupabaseClient, explicit: ResolvedProject | undefined): Promise<HomeEntryPreferences> {
  // Successful project absence is immutable null, NOT resolver failure or self-healing CREATE.
  const projects = await admin.from('projects').select('id').eq('workspace_id', scope.workspaceId).limit(1);
  if (projects.error) throw new HomeStorageError('entry', 'home_project_unavailable');
  const project = explicit ?? (projects.data.length ? await resolveActiveProject(scope.userId) : null);
  if (project && project.workspaceId !== scope.workspaceId) throw new HomeStorageError('entry', 'home_project_unavailable');
  const account = await admin.from('social_accounts').select('id').eq('workspace_id', scope.workspaceId)
    .eq('platform', 'x').eq('meta->>xUserId', scope.xAccountId).is('disconnected_at', null).maybeSingle();
  if (account.error || !account.data) throw new HomeStorageError('entry', 'home_not_found');
  const queue = project ? await readQueueSchedule({ ...project, userId: scope.userId }, account.data.id) : null;
  return { projectId: project?.projectId ?? null, zone: queue?.timeZone ?? null };
}

 
const MENTIONS_PREPARATION_RESERVE_MS = 120_000;
 
const MENTIONS_WAIT_MAX_MS = 180_000;

/** One captured generation. No latest owner lookup, queue, cursor-fill loop or model retry. */
export async function runOwnedHomeInvocation(invocation: HomeOwnedInvocationContext): Promise<void> {
  const startedAt = Date.now();
  const admin = createAdminSupabase();
  const store = createHomeInvocationStore(invocation, admin);
  if (!await store.startInvocation()) return;
  let failed = false;
  try {
    const rawOriginal = await homeRpc<HomeSnapshot | null>(admin, 'home_read_public', homeScopeArgs(invocation.scope));
    const original = parseHomeSnapshot(rawOriginal, invocation.scope);
    if (!rawOriginal || !original || original.attempt.id !== invocation.attemptId || original.attempt.generation !== invocation.generation
      || original.attempt.invocation_token !== invocation.invocationToken) return;
    // Preserve DB sub-millisecond precision: the public projection normalizes instants for the browser.
    const firstAttempt = await isFirstHomeAttempt(invocation.scope, rawOriginal.attempt.opened_at, admin);
    let context: AiContext | null = null;
    if (original.attempt.composer_project_id !== null) {
      try {
        context = await readHomeAiContext({ userId: invocation.scope.userId, workspaceId: invocation.scope.workspaceId,
          projectId: original.attempt.composer_project_id }, firstAttempt);
      } catch { failed = true; }
    }
    const discover = { admin, env: process.env, now: () => new Date(), fetchSearchPage: createXGateway({ admin }).searchTweets,
      embed: defaultFeedsEmbedders({ feature: 'home_niche', userId: invocation.scope.userId, workspaceId: invocation.scope.workspaceId }) };
    const niche = createNicheSourceAdapter({ discover, listHandledPostIds: (scope) => listHandledPostIds(scope, admin),
      reserveFeedsSearch: store.reserveFeedsSearch });
     
    const lead = createLeadSourceAdapter({ admin, discover, listHandledPostIds: (scope) => listHandledPostIds(scope, admin),
      reserveFeedsSearch: store.reserveFeedsSearch });
     
    // taken from committed rows (not a settled partial taken while the prewarm was still running).
    // A retry visits only the steps the retry CAS admitted (the filter below); Mentions stays last, as on entry.
     
    const addressBySource = new Map<HomeSourceStepAddress['source'], HomeSourceStepAddress>();
    const candidatesBySource = new Map<HomeSourceStepAddress['source'], Map<string, InternalCandidate>>();
    const prepare = async (address: HomeSourceStepAddress, candidate: InternalCandidate) => {
      try { await prepareHomeCandidate({ invocation, address, candidate }); }
      catch (error) {
        if (!(error instanceof HomeStorageError && ['home_capacity', 'home_target_fenced', 'home_no_refill', 'home_own_author'].some((code) => error.code.includes(code)))) failed = true;
      }
    };
    const work = invocation.cause === 'entry' ? ['niche', 'mentions', 'lead'] as const : ['niche', 'mentions'] as const;
     
    let dayCompleted = false;
    const completeDay = async () => {
      if (invocation.cause !== 'entry' || dayCompleted) return;
      dayCompleted = true;
      for (const appended of await store.completeDaySelection()) {
        const candidate = candidatesBySource.get(appended.source)?.get(appended.targetKey);
        const address = addressBySource.get(appended.source);
        if (candidate?.context && address) await prepare(address, candidate);
      }
    };
    for (const source of work) {
      const existing = original.sources.find((row) => row.source === source);
      const paidNicheRetry = source === 'niche' && invocation.cause === 'retry' && original.attempt.admitted_work.some((item) => {
        const work = z.object({ stepId: homeIdSchema, proof: z.string() }).passthrough().safeParse(item);
        return work.success && work.data.stepId === existing?.id && work.data.proof === 'niche_paid_transient';
      });
      if (invocation.cause === 'retry' && (!existing || !original.attempt.admitted_work.some((item) =>
        z.object({ stepId: homeIdSchema }).passthrough().parse(item).stepId === existing.id))) continue;
      const address: HomeSourceStepAddress = { scope: invocation.scope, attemptId: invocation.attemptId, source,
        stepId: existing?.id ?? randomUUID() };
      let page: SourcePage | null = null;
      try {
        if (source === 'mentions') {
          if (!existing) {
            const leaseLeft = Date.parse(original.attempt.expires_at) - Date.parse(original.dbNow);
            await awaitHomeMentionsPrewarm(invocation.scope,
              Math.min(startedAt + leaseLeft - MENTIONS_PREPARATION_RESERVE_MS, startedAt + MENTIONS_WAIT_MAX_MS));
          }
          page = await mentionsSourceAdapter({ ...address, source, context, firstAttempt, retry: invocation.cause === 'retry' }, { persistence: store });
        }
        else if (source === 'lead') {
          await completeDay();
          page = await lead({ ...address, source, context, firstAttempt, retry: false }, { persistence: store });
        }
        else {
          // Only the new paid retry consumes the day's protected captured input; never a later Context snapshot.
          const captured = paidNicheRetry ? z.object({
            normalizedQuery: z.string().min(1), purpose: z.literal('home'), cursor: z.string().nullable(),
            exclusions: z.array(z.string()), contextFingerprint: z.string().min(1), topicRevision: z.string().min(1),
            nicheInput: z.object({ sinceTime: z.number().int().nonnegative(),
              // Canonical Context has no runtime codec. Check its consumed identity/topic fields, retaining original bytes.
              context: z.custom<AiContext>(value => z.object({
                scope: z.object({ userId: homeIdSchema, workspaceId: homeIdSchema, projectId: homeIdSchema }),
                fingerprint: z.string().min(1), promptFragment: z.string(), deliveryFragment: z.string(),
                sections: z.object({ interests: z.object({ niches: z.array(z.string()), selection: z.unknown().nullable() }) }),
              }).safeParse(value).success),
            }),
          }).parse(existing?.discovery) : null;
          const nicheContext = captured ? captured.nicheInput.context : context;
          const topics = evaluateNicheTopics(nicheContext);
          if (topics.kind === 'none') {
            const lease = await store.claimSourceStep({ ...address, retry: invocation.cause === 'retry', discovery: {
              normalizedQuery: '', purpose: 'home', cursor: null,
              exclusions: homeDiscoveryExclusions(invocation.scope, await listHandledPostIds(invocation.scope, admin)),
              contextFingerprint: topics.snapshot.contextFingerprint, topicRevision: topics.snapshot.topicRevision,
            } });
            const settled = lease.disposition === 'claimed' ? await store.settleNicheNoTopics(address) : lease;
            page = settled.checkpoint;
          } else if (topics.kind === 'topics') {
            page = await niche({ ...address, source, context: nicheContext, firstAttempt, retry: invocation.cause === 'retry',
              ...(captured ? { discovery: captured } : {}) }, { persistence: store });
          } else { failed = true; }
        }
        if (!page) continue;
        page.step = internalSourceStepSchema.parse(page.step);
        if (!page.step.invocationSettled || page.step.dispatch.state !== 'succeeded') continue;
        // Existing free/local retry cannot select again; a newly funded niche retry gets its FIRST selection only.
        if (invocation.cause === 'retry' && !paidNicheRetry) continue;
        addressBySource.set(source, address);
        candidatesBySource.set(source, new Map(page.candidates.map((candidate) => [candidate.targetKey, candidate] as const)));
        for (const candidate of page.candidates) {
          if (candidate.context) await prepare(address, candidate);
        }
      } catch { failed = true; }
    }
     
    await completeDay();
  } catch { failed = true; }
  finally {
    // CAS may already have ended. A stale callback never updates a replacement generation.
    try { await store.finishInvocation(failed ? 'failed' : 'complete'); } catch { /* Original protected rows remain authority. */ }
  }
}

/** Free POST observation uses original operation evidence; never claims/reserves/starts work. */
async function reconcileCurrent(scope: RepliesScope, current: HomeSnapshot, admin: SupabaseClient): Promise<void> {
  await homeRpc(admin, 'home_expire_invocation', { ...homeScopeArgs(scope), p_attempt: current.attempt.id });
  const originalEnded = current.attempt.expires_at <= current.dbNow || !['scheduled', 'running'].includes(current.attempt.invocation_state);
  for (const row of current.sources) {
    if (!originalEnded || row.step.invocationSettled) continue;
    const address: HomeSourceStepAddress = { scope, attemptId: current.attempt.id, stepId: row.id, source: row.source };
    if (row.source === 'own') await reconcileOwnSourceStep({ address, expectedRevision: row.revision }, admin);
    else await reconcileSourceOperation(address, admin);
  }
  for (const target of current.targets) {
    if (target.handled_at !== null) continue;
    if (target.slots.some((slot) => slot.bindingValid && slot.proof !== null && slot.ended && !slot.accepted)) {
      await readHomePreparation({ scope, claimId: target.claim_id, operationId: target.preparation_operation_id });
    }
    if (target.kind === 'reply' && target.position !== null && target.native?.status === 'sent') {
      await homeRpc(admin, 'home_reconcile_card', { ...homeScopeArgs(scope), p_card: target.id,
        p_revision: target.revision, p_kind: 'reply', p_receipt: target.native.requestId });
    }
  }
}

function register(invocation: HomeOwnedInvocationContext): boolean {
  try { after(afterTask('home', 'invocation_failed', () => runOwnedHomeInvocation(Object.freeze({ ...invocation, scope: Object.freeze({ ...invocation.scope }) })))); return true; }
  catch { return false; }
}

export type HomeEntryResult = { view: HomeView; disposition: 'admitted' | 'joined' | 'not_admitted' };

/** The existing ENTRY path, with its real admission disposition retained for onboarding. */
export async function prepareHomeEntry(scope: RepliesScope, raw: HomeEnterCommand,
  admin = createAdminSupabase(), project?: ResolvedProject): Promise<HomeEntryResult> {
  const command = homeEnterCommandSchema.parse(raw);
  await reauthorizeHomeScope(admin, scope);
  if (isSelfHostOriginPair() && await canStartXRead(scope, admin)) scheduleFirstXRead(scope);
  if (!await canStartMixedJob(scope, admin)) {
    return { view: await present(scope, admin, await snapshot(scope, admin), 'unavailable'), disposition: 'not_admitted' };
  }
  let preferences: HomeEntryPreferences;
  try { preferences = await entryPreferences(scope, admin, project); }
  catch { return { view: await present(scope, admin, await snapshot(scope, admin), 'unavailable'), disposition: 'not_admitted' }; }
  const prior = await snapshot(scope, admin);
  const storedZone = prior && prior.attempt.ends_at > prior.dbNow ? prior.attempt : null;
  const picked = pickZone({ queue: preferences.zone, hint: command.timeZoneHint, stored: storedZone?.time_zone });
  if (!picked) return { view: await present(scope, admin, prior, 'waiting_for_zone'), disposition: 'not_admitted' };
  if (!timeZoneHintSchema.safeParse(picked.zone).success) return { view: await present(scope, admin, prior, 'unavailable'), disposition: 'not_admitted' };
  if (prior) await reconcileCurrent(scope, prior, admin);
  const entry = await admitHomeEntry({ scope, timeZone: picked.zone,
    zoneSource: picked.tier === 'queue' ? 'queue' : picked.tier === 'hint' ? 'browser_hint' : storedZone!.zone_source,
    composerProjectId: preferences.projectId }, admin);
  if (entry.disposition === 'admitted') {
    // Shared mentions registration is admitted ENTRY only, not a source result or financial permit.
    await startHomeMentionsPrewarm(scope);
    if (!register(entry.context)) {
      await createHomeInvocationStore(entry.context, admin).finishInvocation('failed');
      return { view: await readHomeView(scope, admin), disposition: entry.disposition };
    }
  }
  return { view: await present(scope, admin, parseHomeSnapshot(entry.snapshot, scope)), disposition: entry.disposition };
}

export async function prepareHomeView(scope: RepliesScope, raw: HomePrepareCommand, admin = createAdminSupabase()): Promise<HomeView> {
  const command = homePrepareCommandSchema.parse(raw);
  await reauthorizeHomeScope(admin, scope);
  const current = await snapshot(scope, admin);
  if (!current || current.attempt.id !== command.attemptId) throw new HomeStorageError('prepare', 'home_not_found');
  if (command.retry && !await canStartMixedJob(scope, admin)) {
    return present(scope, admin, current, 'unavailable');
  }
  await reconcileCurrent(scope, current, admin);
  if (command.retry) {
    const retry = await admitHomeRetryInvocation({ scope, attemptId: command.attemptId }, admin);
    if (retry.disposition === 'admitted' && !register(retry.context)) {
      await createHomeInvocationStore(retry.context, admin).finishInvocation('failed');
    }
  }
  return present(scope, admin, parseHomeSnapshot(await homeRpc(admin, 'home_expose_current', {
    ...homeScopeArgs(scope), p_attempt: command.attemptId }), scope));
}

export async function mutateHomeCard(scope: RepliesScope, cardId: string, raw: HomeCardCommand, admin = createAdminSupabase()): Promise<HomeView> {
  const command = homeCardCommandSchema.parse(raw);
  homeIdSchema.parse(cardId);
  await reauthorizeHomeScope(admin, scope);
  const current = await snapshot(scope, admin);
  const card = current?.targets.find((target) => target.id === cardId && target.position !== null);
  if (!card || card.kind !== command.kind) throw new HomeStorageError('card', 'home_not_found');
  if (card.revision !== command.revision) throw new HomeStorageError('card', 'home_stale_revision');
  if (command.action === 'dismiss') {
    await homeRpc(admin, 'home_dismiss_card', { ...homeScopeArgs(scope), p_card: cardId, p_revision: command.revision, p_kind: command.kind });
  } else {
    const receipt = command.action === 'reconcile_reply' ? command.receipt.nativeReplyRequestId : command.receipt.composerDraftId;
    if (command.action === 'reconcile_draft') {
      const ref = card.drafts.find((draft) => draft.bound_post_id === receipt && draft.composer_project_id !== null);
      if (!ref?.composer_project_id) throw new HomeStorageError('card', 'home_not_found');
      await getEntry({ ...scope, projectId: ref.composer_project_id }, receipt);
    }
    await homeRpc(admin, 'home_reconcile_card', { ...homeScopeArgs(scope), p_card: cardId, p_revision: command.revision, p_kind: command.kind, p_receipt: receipt });
  }
  return readHomeView(scope, admin);
}
