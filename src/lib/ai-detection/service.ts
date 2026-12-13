import 'server-only';




import { setTimeout as delay } from 'node:timers/promises';

import type { SupabaseClient } from '@supabase/supabase-js';

import { ComposerDraftError, getEntry, type ComposerScope } from '@/lib/composer-drafts/service';
import { resolveComposerXLength } from '@/lib/composer/x-length';
import { contentFingerprint } from '@/lib/jev/evaluator';
import { AI_TELLS_V1_VERSION, aiTellsPolicy } from '@/lib/jev/ai-tells-v1';
import type { DecisionProvider } from '@/lib/jev/provider';
import type { SpendAttribution } from '@/lib/spend/features';
import { createTypeSafeProvider } from '@/lib/jev/typesafe-adapter';
import { logEvent, logWarn } from '@/lib/log';
import { weightedLength } from '@/lib/platforms/weighted';
import { createAdminSupabase } from '@/lib/services/supabase';

import { canonicalize, originalSpan, passesGate, type CanonicalText } from './canonical';
import { AI_DETECTION_BANDS, aiDetectionBand, type AiDetectionReason, type AiDetectionResult } from './contract';
import { judgeAiTells } from './judge';
import { lintAiTells, lintTableState } from './lint';
import { aiTellsScore } from './score';
import {
  acquireDetection,
  commitDetection,
  committedDetection,
  releaseDetection,
  type AiDetectionOwner,
  type CachedScore,
} from './store';

 
const LINT_TABLE_VERSION = contentFingerprint('lint-table', AI_TELLS_V1_VERSION, aiTellsPolicy.version, lintTableState());

/** The judge's own budget: one attempt plus the adapter's single retry fit inside it. */
export const JUDGE_DEADLINE_MS = 25_000;
export const JUDGE_ATTEMPT_TIMEOUT_MS = 12_000;
/** The single-flight lease outlives the judge deadline, so a live holder is never taken over. */
export const DETECTION_LEASE_MS = 40_000;
export const CACHE_TTL_MS = 30 * 24 * 60 * 60 * 1000;
/** A follower waits this long for the holder's committed score before answering busy. */
export const FOLLOWER_WAIT_MS = 8_000;
export const FOLLOWER_POLL_MS = 500;

export type AiDetectionOutcome =
  | { ok: true; result: AiDetectionResult }
  | { ok: false; error: 'not_found' | 'text_too_long' | 'detection_busy' | 'detection_unavailable' };

export interface AiDetectionDeps {
  client: SupabaseClient;
  now: () => Date;
  sleep: (ms: number) => Promise<void>;
  getEntry: typeof getEntry;
  charLimit: (workspaceId: string) => Promise<number>;
  /** Created lazily: a missing credential is a 503 after the free steps, never a crash on import. */
  provider: (spend: SpendAttribution) => DecisionProvider;
}

function resolveDeps(overrides: Partial<AiDetectionDeps>): AiDetectionDeps {
  return {
    client: overrides.client ?? createAdminSupabase(),
    now: overrides.now ?? (() => new Date()),
    sleep: overrides.sleep ?? ((ms) => delay(ms)),
    getEntry: overrides.getEntry ?? getEntry,
    charLimit: overrides.charLimit ?? (async (workspaceId) => (await resolveComposerXLength(workspaceId)).charLimit),
    provider: overrides.provider ?? ((spend) => createTypeSafeProvider({ spend })),
  };
}

const unavailable = { ok: false, error: 'detection_unavailable' } as const;

function scored(canonical: CanonicalText, cached: CachedScore): AiDetectionOutcome {
  const band = aiDetectionBand(cached.score);
  const reasons: AiDetectionReason[] = cached.reasons.map((reason) => ({
    text: reason.text,
    ...originalSpan(canonical, reason),
  }));
  return { ok: true, result: { status: 'scored', score: cached.score, band, label: AI_DETECTION_BANDS.labels[band], reasons } };
}

export async function detectAiTells(
  scope: ComposerScope,
  input: { draftId: string; partId: string; text: string },
  overrides: Partial<AiDetectionDeps> = {},
): Promise<AiDetectionOutcome> {
  const deps = resolveDeps(overrides);
  const trace = { draftId: input.draftId, partId: input.partId };

  // 1. Owner and part, before any cache, credit or provider work.
  try {
    const entry = await deps.getEntry(scope, input.draftId);
    if (!entry.parts.some((part) => part.id === input.partId)) return { ok: false, error: 'not_found' };
  } catch (error) {
    if (error instanceof ComposerDraftError && error.status === 404) return { ok: false, error: 'not_found' };
    throw error;
  }

  // 2. The part limit X already enforces for this workspace's account, before hashing.
  if (weightedLength('x', input.text) > await deps.charLimit(scope.workspaceId)) {
    return { ok: false, error: 'text_too_long' };
  }

  // 3-4. Free steps on the one canonical text.
  const canonical = canonicalize(input.text);
  if (!passesGate(canonical.text)) return { ok: true, result: { status: 'too_short' } };
  const lint = lintAiTells(canonical.text);
  let judgeProvider: DecisionProvider;
  try {
    judgeProvider = deps.provider({ feature: 'ai_detection', userId: scope.userId, workspaceId: scope.workspaceId });
  } catch {
    logWarn('composer-chat', 'ai_detection_refused', { ...trace, stage: 'provider' });
    return unavailable;
  }
  const model = judgeProvider.modelVersion;
  const fingerprint = contentFingerprint(model, AI_TELLS_V1_VERSION, aiTellsPolicy.version, { text: canonical.text, lint: LINT_TABLE_VERSION });
  const owner: AiDetectionOwner = { ...scope, draftId: input.draftId, partId: input.partId };

  // 5. Single flight.
  let generation: number | null = null;
  const waitUntil = deps.now().getTime() + FOLLOWER_WAIT_MS;
  for (;;) {
    const now = deps.now();
    const acquired = await acquireDetection(deps.client, {
      owner, fingerprint, leaseExpiresAt: new Date(now.getTime() + DETECTION_LEASE_MS), now,
    });
    if (acquired.state === 'hit') {
      logEvent('composer-chat', 'ai_detection_scored', { ...trace, cache: 'hit' });
      return scored(canonical, acquired);
    }
    if (acquired.state === 'acquired') {
      generation = acquired.generation;
      break;
    }
    if (now.getTime() >= waitUntil) {
      logWarn('composer-chat', 'ai_detection_refused', { ...trace, stage: 'lease', outcome: 'busy' });
      return { ok: false, error: 'detection_busy' };
    }
    await deps.sleep(FOLLOWER_POLL_MS);
  }

  const releaseLease = () => releaseDetection(deps.client, { userId: scope.userId, fingerprint, generation, now: deps.now() })
    .catch(() => logWarn('composer-chat', 'ai_detection_lease_release_failed', trace));

  let j: number;
  try {
    j = await judgeAiTells(judgeProvider, canonical.text, {
      deadlineAt: deps.now().getTime() + JUDGE_DEADLINE_MS,
      timeoutMs: JUDGE_ATTEMPT_TIMEOUT_MS,
    });
  } catch {
    await releaseLease();
    logWarn('composer-chat', 'ai_detection_failed', { ...trace, stage: 'judge' });
    return unavailable;
  }

  // 7. The fenced commit.
  const result: CachedScore = { score: aiTellsScore(j, lint.l), reasons: lint.reasons };
  const committedAt = deps.now();
  try {
    await commitDetection(deps.client, {
      owner,
      fingerprint,
      generation,
      score: result.score,
      reasons: result.reasons,
      expiresAt: new Date(committedAt.getTime() + CACHE_TTL_MS),
      now: committedAt,
    });
  } catch {
    // Rolled back or lost in transit: the database decides which.
    try {
      const committed = await committedDetection(deps.client, { fingerprint, generation });
      if (committed) {
        logEvent('composer-chat', 'ai_detection_scored', { ...trace, cache: 'miss', commit: 'read_back' });
        return scored(canonical, committed);
      }
    } catch {
      logWarn('composer-chat', 'ai_detection_read_back_failed', trace);
    }
    await releaseLease();
    logWarn('composer-chat', 'ai_detection_failed', { ...trace, stage: 'commit' });
    return unavailable;
  }
  logEvent('composer-chat', 'ai_detection_scored', { ...trace, cache: 'miss' });
  return scored(canonical, result);
}
