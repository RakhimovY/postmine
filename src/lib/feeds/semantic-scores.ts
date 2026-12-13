import 'server-only';

import { semanticOwnerHash } from '@/lib/post-analysis';
import type { FeedScope } from './store';
import type { GatewayAdmin } from '@/lib/x-gateway/ledger';

export const SEMANTIC_SCORE_CACHE_POLICY = {
  ttlMs: 24 * 60 * 60 * 1000,
  maxRowsPerOwner: 10_000,
  ioDeadlineMs: 500,
  rpcChunkSize: 128,
} as const;

export interface SemanticScoreRow { key: string; score: number }
export interface SemanticScoreStore {
  read(keys: readonly string[], signal: AbortSignal): Promise<ReadonlyMap<string, number>>;
  write(rows: readonly SemanticScoreRow[], signal: AbortSignal): Promise<void>;
}

export function validSemanticScore(score: unknown): score is number {
  return typeof score === 'number' && Number.isFinite(score) && score >= -1 && score <= 1;
}

/** Raw bounded RPC adapter. Only the request wrapper below owns failure/deadline policy. */
export function createSemanticScoreStore(admin: GatewayAdmin, scope: FeedScope): SemanticScoreStore {
  const ownerHash = semanticOwnerHash(scope);
  return {
    async read(keys, signal) {
      const { data, error } = await admin.rpc('feeds_read_semantic_scores', {
        p_owner_hash: ownerHash, p_keys: keys,
      }).abortSignal(signal);
      if (error) throw error;
      if (!Array.isArray(data)) throw new Error('invalid semantic cache response');
      const requested = new Set(keys);
      const scores = new Map<string, number>();
      for (const row of data) {
        if (!row || typeof row !== 'object' || typeof row.key !== 'string'
          || typeof row.score !== 'string' || !/^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:e[+-]?\d+)?$/i.test(row.score)) {
          throw new Error('invalid semantic cache row');
        }
        // The RPC emits shortest round-trip DOUBLE text; reject any legacy numeric wire.
        const score = Number(row.score);
        if (requested.has(row.key) && validSemanticScore(score)) scores.set(row.key, score);
      }
      return scores;
    },
    async write(rows, signal) {
      const { error } = await admin.rpc('feeds_store_semantic_scores', {
        p_owner_hash: ownerHash, p_rows: rows,
      }).abortSignal(signal);
      if (error) throw error;
    },
  };
}

/** One request: one failed cache operation disables later I/O, never embedding assessment. */
export function createRequestSemanticScores(store: SemanticScoreStore) {
  let unavailable = false;

  async function bounded<T>(operation: (signal: AbortSignal) => Promise<T>, miss: T): Promise<T> {
    if (unavailable) return miss;
    const controller = new AbortController();
    let timer: NodeJS.Timeout | undefined;
    try {
      const deadline = new Promise<T>((resolve) => {
        timer = setTimeout(() => {
          unavailable = true;
          controller.abort();
          resolve(miss);
        }, SEMANTIC_SCORE_CACHE_POLICY.ioDeadlineMs);
      });
      // Schedule inside the try: even a synchronous adapter throw becomes a miss.
      return await Promise.race([Promise.resolve().then(() => operation(controller.signal)), deadline]);
    } catch {
      unavailable = true;
      controller.abort();
      return miss;
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    async read(keys: readonly string[]): Promise<ReadonlyMap<string, number>> {
      const unique = [...new Set(keys)];
      if (unique.length === 0) return new Map();
      return bounded(async (signal) => {
        const hits = new Map<string, number>();
        for (let offset = 0; offset < unique.length; offset += SEMANTIC_SCORE_CACHE_POLICY.rpcChunkSize) {
          if (signal.aborted) break;
          const chunk = unique.slice(offset, offset + SEMANTIC_SCORE_CACHE_POLICY.rpcChunkSize);
          const result = await store.read(chunk, signal);
          if (!(result instanceof Map)) throw new Error('invalid semantic cache scores');
          for (const key of chunk) {
            const score = result.get(key);
            if (validSemanticScore(score)) hits.set(key, score);
          }
        }
        return hits;
      }, new Map<string, number>());
    },
    async write(rows: readonly SemanticScoreRow[]): Promise<void> {
      const unique = new Map(rows.filter((row) => validSemanticScore(row.score)).map((row) => [row.key, row]));
      // Skip the whole persistence input, not the assessment or its candidate list.
      if (unique.size === 0 || unique.size > SEMANTIC_SCORE_CACHE_POLICY.maxRowsPerOwner) return;
      const values = [...unique.values()];
      await bounded(async (signal) => {
        for (let offset = 0; offset < values.length; offset += SEMANTIC_SCORE_CACHE_POLICY.rpcChunkSize) {
          if (signal.aborted) break;
          await store.write(values.slice(offset, offset + SEMANTIC_SCORE_CACHE_POLICY.rpcChunkSize), signal);
        }
      }, undefined);
    },
  };
}
