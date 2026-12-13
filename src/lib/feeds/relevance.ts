


import { createGoogleGenerativeAI } from '@ai-sdk/google';
import { createOpenAI } from '@ai-sdk/openai';
import { cosineSimilarity, embedMany, type EmbeddingModel } from 'ai';
import { z } from 'zod';

import {
  FEEDS_SEMANTIC_PURPOSE, FEEDS_SEMANTIC_RULES_VERSION,
  feedsSemanticKey, type FeedsSemanticParameters,
} from '@/lib/post-analysis';
import {
  createRequestSemanticScores, validSemanticScore, type SemanticScoreStore,
} from './semantic-scores';
import type { SpendAttribution } from '@/lib/spend/features';
import { priceEmbeddingCall, type SpendProvider } from '@/lib/spend/prices';
import { recordSpend } from '@/lib/spend/record';

/** Floor of custom topic feeds and keyword-only discover requests. */
export const FEEDS_RELEVANCE_FLOOR = 0.30;

export interface Embedder {
  model: string;
  embed(values: string[]): Promise<number[][]>;
}

export interface FeedsEmbedders {
  primary: Embedder;
  fallback: Embedder;
}

export interface RelevanceScorer {
  score(items: Array<{ id: string; text: string }>): Promise<ReadonlyMap<string, number>>;
}

export class RelevanceUnavailableError extends Error {
  constructor() {
    super('feeds relevance embedders failed');
    this.name = 'RelevanceUnavailableError';
  }
}

function aiSdkEmbedder(model: string, create: () => EmbeddingModel): Embedder {
  return {
    model,
    async embed(values) {
      const { embeddings } = await embedMany({ model: create(), values });
      return embeddings;
    },
  };
}

const embeddingsUsageBody = z.object({ usage: z.object({ prompt_tokens: z.number().int().nonnegative() }).optional() });

/** The input tokens an embeddings response reports (OpenAI `usage.prompt_tokens`), or null when it reports none. */
async function reportedInputTokens(response: Response): Promise<number | null> {
  let json: unknown;
  try {
    json = await response.json();
  } catch {
    return null;
  }
  const parsed = embeddingsUsageBody.safeParse(json);
  return parsed.success ? (parsed.data.usage?.prompt_tokens ?? null) : null;
}

/**
 * The fetch an embedder's SDK sends its requests through: one spend event per HTTP request at the point it is sent,
 * failures included. A response that reports no token count (or a failed request) carries a null cost, never 0.
 */
function meteredEmbeddingFetch(provider: SpendProvider, model: string, spend: SpendAttribution): (input: RequestInfo | URL, init?: RequestInit) => Promise<Response> {
  const record = (outcome: 'ok' | 'failed', inputTokens: number | null): void => {
    const priced = priceEmbeddingCall(provider, model, inputTokens, new Date());
    recordSpend({
      provider, operation: model, attribution: spend, outcome, inputTokens,
      cachedInputTokens: null, outputTokens: null, units: null, unitKind: null,
      costUsd: priced.costUsd, priceRef: priced.priceRef,
    });
  };
  return async (input, init) => {
    let response: Response;
    try {
      response = await fetch(input, init);
    } catch (error) {
      record('failed', null);
      throw error;
    }
    if (!response.ok) {
      record('failed', null);
      return response;
    }
    record('ok', await reportedInputTokens(response.clone()));
    return response;
  };
}

/** Keys are read at call time; a missing key surfaces as that embedder's failure. Every request is attributed to `spend`. */
export function defaultFeedsEmbedders(spend: SpendAttribution): FeedsEmbedders {
  return {
    primary: aiSdkEmbedder('text-embedding-3-small', () => createOpenAI({
      apiKey: process.env.OPENAI_API_KEY,
      fetch: meteredEmbeddingFetch('openai', 'text-embedding-3-small', spend),
    }).embedding('text-embedding-3-small')),
    fallback: aiSdkEmbedder('gemini-embedding-001', () => createGoogleGenerativeAI({
      apiKey: process.env.GOOGLE_GENERATIVE_AI_API_KEY,
      fetch: meteredEmbeddingFetch('google', 'gemini-embedding-001', spend),
    }).embedding('gemini-embedding-001')),
  };
}

/**
 * One scorer per request: the query vector is embedded once per model, and a primary failure
 * at any page re-scores every text seen in this request with the fallback model.
 */
export function createRelevanceScorer(
  embedders: FeedsEmbedders,
  query: string,
  reuse: { store: SemanticScoreStore; parameters: FeedsSemanticParameters },
): RelevanceScorer {
  const cache = createRequestSemanticScores(reuse.store);
  const texts = new Map<string, string>();
  const scores = new Map<string, number>();
  let active: 'primary' | 'fallback' = 'primary';
  let queryVector: number[] | null = null;

  async function assess(embedder: Embedder, items: Array<[string, string]>): Promise<boolean> {
    const keyed = items.map(([id, text]) => ({
      id, text, key: feedsSemanticKey({
        text, displayQuery: query, model: embedder.model,
        purpose: FEEDS_SEMANTIC_PURPOSE, rulesVersion: FEEDS_SEMANTIC_RULES_VERSION,
        parameters: reuse.parameters,
      }),
    }));
    const hits = await cache.read(keyed.map((item) => item.key));
    const pending = keyed.filter(({ id, key }) => {
      const hit = hits.get(key);
      if (validSemanticScore(hit)) {
        scores.set(id, hit);
        return false;
      }
      return true;
    });
    if (pending.length === 0) return true;

    // Only embedding failure selects fallback. Cache I/O never enters this catch.
    try {
      const values = pending.map((item) => item.text);
      const vectors = await embedder.embed(queryVector ? values : [query, ...values]);
      if (!queryVector) queryVector = vectors.shift() ?? null;
      if (!queryVector || vectors.length !== pending.length) throw new Error('embedding count mismatch');
      for (let i = 0; i < pending.length; i++) {
        const cosine = cosineSimilarity(queryVector, vectors[i]);
        if (!Number.isFinite(cosine)) throw new Error('invalid cosine score');
        scores.set(pending[i].id, Math.max(-1, Math.min(1, cosine)));
      }
    } catch {
      return false;
    }
    await cache.write(pending.map(({ id, key }) => ({ key, score: scores.get(id)! })));
    return true;
  }

  return {
    /** Scores every candidate; a model switch replaces the score map of the WHOLE request. */
    async score(items: Array<{ id: string; text: string }>): Promise<ReadonlyMap<string, number>> {
      const changed = new Map<string, string>();
      for (const { id, text } of items) {
        if (texts.get(id) !== text || !scores.has(id)) {
          scores.delete(id);
          changed.set(id, text);
        }
        texts.set(id, text);
      }
      if (changed.size === 0) return scores;
      if (active === 'primary') {
        if (await assess(embedders.primary, [...changed])) return scores;
        active = 'fallback';
        queryVector = null;
        scores.clear();
        if (!await assess(embedders.fallback, [...texts])) throw new RelevanceUnavailableError();
        return scores;
      }
      if (!await assess(embedders.fallback, [...changed])) throw new RelevanceUnavailableError();
      return scores;
    },
  };
}
