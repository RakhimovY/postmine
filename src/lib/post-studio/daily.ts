import 'server-only';
 
import { readAiContext } from '@/lib/ai-context/context';
import { loadProfile } from '@/lib/agents/feed-store';
import { logError, logEvent } from '@/lib/log';
import { onboardingCompletedAt } from '@/lib/onboarding/completion';
import { POST_LIBRARY_NICHES, type PostLibraryNiche } from '@/lib/post-library/niches';
import { pickSamples } from '@/lib/post-library/pick';
import { compactWhitespace } from '@/lib/services/html-text';
import { createAdminSupabase } from '@/lib/services/supabase';
import { generalAiReady } from '@/lib/selfhost-jobs';
import { readVoiceStateRow } from '@/lib/tone/voice-state';
import { OWN_POST_WINDOW_WAIT_MS, TONE_LOOKUP_DEADLINE_MS, TONE_MODEL_DEADLINE_MS } from '@/lib/tone/writer';
import type { DailyEnsureResponse } from './contract';
import { resolveStudioDay } from './day';
import { generateStudioPost, StudioPostError } from './generate';
import { claimDaily, commitDaily, finishRun, type DailyPostInput } from './repo';
import { mainProductOf, type StudioScope } from './writers';

const DAILY_POSTS = 4;
/** With a main product: two product posts, then two about the account. Without one: four about the account. */
const DAILY_PRODUCT_POSTS = 2;
/** The voice job's own maximum: a voice still pending this long after completion is not coming, so the batch writes in the neutral tone. */
const VOICE_WAIT_MS = OWN_POST_WINDOW_WAIT_MS + TONE_LOOKUP_DEADLINE_MS + TONE_MODEL_DEADLINE_MS;

export type DailyRun = { scope: StudioScope; localDay: string; runId: string; leaseToken: string };
export type DailyStart = { response: DailyEnsureResponse; run: DailyRun | null };

const isPostLibraryNiche = (value: string): value is PostLibraryNiche => (POST_LIBRARY_NICHES as readonly string[]).includes(value);

/** Gates, then the claim. Only a fresh claim returns a run; the caller hands it to runDailyBatch in after(). */
export async function startDailyBatch(scope: StudioScope, zoneHint: string | null, now = new Date()): Promise<DailyStart> {
  const { today } = await resolveStudioDay({ ...scope, zoneHint });
  const waiting = (reason: NonNullable<DailyEnsureResponse['reason']>): DailyStart => ({ response: { state: 'waiting', reason, today }, run: null });
  const completedAt = await onboardingCompletedAt(scope.userId);
  if (!completedAt) return waiting('onboarding_incomplete');
  const profile = await loadProfile(scope.workspaceId, scope.projectId);
  if (!profile?.aboutMe?.trim()) return waiting('about_missing');
  if (!generalAiReady()) return waiting('generation_failed');
  const voice = await readVoiceStateRow(createAdminSupabase(), scope);
  if (voice.error) throw new Error(`studio daily voice read failed: ${voice.error.message}`);
  if (voice.voiceState === 'pending' && now.getTime() - Date.parse(completedAt) < VOICE_WAIT_MS) {
    return { response: { state: 'preparing', reason: 'voice_pending', today }, run: null };
  }
  const claim = await claimDaily({ userId: scope.userId, localDay: today, now });
  if (!claim.claimed) {
    return { response: { state: claim.state, reason: claim.state === 'failed' ? 'attempts_exhausted' : null, today }, run: null };
  }
  return {
    response: { state: 'preparing', reason: null, today },
    run: { scope, localDay: today, runId: claim.runId!, leaseToken: claim.leaseToken! },
  };
}

/** Generates the four posts (no ledger rows: PostMine-funded, spend logged) and commits them. A failure ends the run; the batch retries after its lease. */
export async function runDailyBatch(run: DailyRun): Promise<void> {
  const { scope } = run;
  const started = Date.now();
  const spend = { feature: 'post_studio' as const, userId: scope.userId, workspaceId: scope.workspaceId };
  try {
    const [context, product] = await Promise.all([readAiContext(scope), mainProductOf(scope.projectId)]);
    // A site that is not read yet says nothing about the product: its slots go to the person.
    const main = product?.read_status === 'ready' ? product : null;
    const productLabel = main ? (main.name ?? main.host) : '';
    const slots = Array.from({ length: DAILY_POSTS }, (_, index) => (main && index < DAILY_PRODUCT_POSTS
      ? { about: 'product' as const, label: productLabel }
      : { about: 'profile' as const, label: '' }));
    const niches = context.sections.interests.niches.filter(isPostLibraryNiche);
    const samples = await pickSamples({ userId: scope.userId, niches, n: DAILY_POSTS });
    const settled = await Promise.allSettled(slots.map(async (slot, index): Promise<{ post: DailyPostInput; costUsd: number }> => {
      const sample = samples[index];
      const usable = sample?.skeleton ? { text: sample.text, skeleton: sample.skeleton } : undefined;
      const shape = usable ? 'liked' as const : 'free' as const;
      const result = await generateStudioPost({ aiContext: context, about: slot.about, aboutLabel: slot.label, shape, sample: usable, spend });
      return {
        post: { about: slot.about, about_label: slot.about === 'product' ? slot.label : null, shape, text: result.text,
          sample_id: usable ? samples[index]!.id : null },
        costUsd: result.telemetry.reduce((sum, value) => sum + (value.costUsd ?? 0), 0),
      };
    }));
    // A post that fails drops out of the batch; the batch fails only when no post passed.
    const generated = settled.flatMap((item) => (item.status === 'fulfilled' ? [item.value] : []));
    if (generated.length === 0) throw (settled[0] as PromiseRejectedResult).reason;
    // Keep the first slot, independent of completion order. All completed calls still count toward spend.
    const seen = new Set<string>();
    const posts = generated.flatMap(({ post }) => {
      const key = compactWhitespace(post.text);
      if (seen.has(key)) return [];
      seen.add(key);
      return [post];
    });
    const costUsd = generated.reduce((sum, item) => sum + item.costUsd, 0);
    await commitDaily({ userId: scope.userId, workspaceId: scope.workspaceId, localDay: run.localDay, runId: run.runId, posts });
    logEvent('post-studio', 'daily_batch', { surface: 'daily', result: posts.length === DAILY_POSTS ? 'ok' : 'partial', posts: posts.length, failed: DAILY_POSTS - posts.length,
      product: slots.filter((slot) => slot.about === 'product').length, samples: samples.length, durationMs: Date.now() - started, costUsd });
  } catch (error) {
    const errorCode = error instanceof StudioPostError ? error.reason : 'batch_failed';
    logError('post-studio', 'daily_batch_failed', error, { surface: 'daily', errorCode, durationMs: Date.now() - started });
    await finishRun({ runId: run.runId, leaseToken: run.leaseToken, now: new Date(), status: 'failed', errorCode });
  }
}
