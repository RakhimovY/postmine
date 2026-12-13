import 'server-only';




import type { SupabaseClient } from '@supabase/supabase-js';

import type { AiDetectionReason } from './contract';

/** The server-resolved owner and part, re-verified inside every RPC. */
export type AiDetectionOwner = {
  userId: string;
  workspaceId: string;
  projectId: string;
  draftId: string;
  partId: string;
};

export type CachedScore = { score: number; reasons: AiDetectionReason[] };

export type AcquireOutcome =
  | { state: 'acquired'; generation: number }
  | ({ state: 'hit' } & CachedScore)
  | { state: 'busy' };

function ownerArgs(owner: AiDetectionOwner) {
  return {
    p_user_id: owner.userId,
    p_workspace_id: owner.workspaceId,
    p_project_id: owner.projectId,
    p_draft_id: owner.draftId,
    p_part_id: owner.partId,
  };
}

function cachedScore(value: Record<string, unknown>): CachedScore {
  const score = Number(value.score);
  if (!Number.isFinite(score) || !Array.isArray(value.reasons)) throw new Error('ai_detection_invalid_cache_row');
  return { score, reasons: value.reasons as AiDetectionReason[] };
}

export async function acquireDetection(client: SupabaseClient, input: {
  owner: AiDetectionOwner;
  fingerprint: string;
  leaseExpiresAt: Date;
  now: Date;
}): Promise<AcquireOutcome> {
  const { data, error } = await client.rpc('ai_detection_acquire', {
    ...ownerArgs(input.owner),
    p_fingerprint: input.fingerprint,
    p_lease_expires_at: input.leaseExpiresAt.toISOString(),
    p_now: input.now.toISOString(),
  });
  if (error) throw new Error(`ai_detection_acquire_failed:${error.message}`);
  const value = (data ?? {}) as Record<string, unknown>;
  if (value.state === 'acquired' && Number.isSafeInteger(value.generation)) {
    return { state: 'acquired', generation: Number(value.generation) };
  }
  if (value.state === 'hit') return { state: 'hit', ...cachedScore(value) };
  if (value.state === 'busy') return { state: 'busy' };
  throw new Error('ai_detection_invalid_acquire_response');
}

/** Stores the score, fenced on the holder's generation (a stale holder is refused). */
export async function commitDetection(client: SupabaseClient, input: {
  owner: AiDetectionOwner;
  fingerprint: string;
  generation: number;
  score: number;
  reasons: AiDetectionReason[];
  expiresAt: Date;
  now: Date;
}): Promise<void> {
  const { error } = await client.rpc('ai_detection_commit', {
    ...ownerArgs(input.owner),
    p_fingerprint: input.fingerprint,
    p_generation: input.generation,
    p_score: input.score,
    p_reasons: input.reasons,
    p_expires_at: input.expiresAt.toISOString(),
    p_now: input.now.toISOString(),
  });
  if (error) throw new Error(`ai_detection_commit_failed:${error.message}`);
}

/** Expires the lease only while it still carries this holder's generation. */
export async function releaseDetection(client: SupabaseClient, input: {
  userId: string;
  fingerprint: string;
  generation: number;
  now: Date;
}): Promise<void> {
  const { error } = await client.rpc('ai_detection_release', {
    p_user_id: input.userId,
    p_fingerprint: input.fingerprint,
    p_generation: input.generation,
    p_now: input.now.toISOString(),
  });
  if (error) throw new Error(`ai_detection_release_failed:${error.message}`);
}

/** Read-back after an ambiguous commit: the score committed under exactly this generation, or null. */
export async function committedDetection(client: SupabaseClient, input: {
  fingerprint: string;
  generation: number;
}): Promise<CachedScore | null> {
  const { data, error } = await client.from('ai_detection_results').select('status,generation,score,reasons')
    .eq('fingerprint', input.fingerprint).maybeSingle();
  if (error) throw new Error(`ai_detection_read_failed:${error.message}`);
  if (!data || data.status !== 'scored' || Number(data.generation) !== input.generation) return null;
  return cachedScore(data as Record<string, unknown>);
}
