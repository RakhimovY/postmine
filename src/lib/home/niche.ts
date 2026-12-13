import 'server-only';
import { createHash } from 'node:crypto';
import type { AiContext } from '@/lib/ai-context/types';
import type { RepliesScope } from '@/lib/replies/store';
import type { DiscoverDeps } from '@/lib/feeds/discover';
import { runHomeTopicDiscovery } from '@/lib/feeds/discovery-cache';
import { buildKeywordClause, displayQuery } from '@/lib/feeds/query';
import { keywordsSchema } from '@/lib/feeds/store';
import type { HomeSourceAdapter, SourcePage } from './contract';
import type { HomeInvocationStore } from './store';

export type NicheTopicSnapshot = {
  keywords: readonly string[];
  displayQuery: string;
  normalizedQuery: string;
  contextFingerprint: string;
  topicRevision: string;
};
export type NicheTopicEvaluation =
  | { kind: 'pending' }
  | { kind: 'unavailable'; reason: 'context_unavailable' }
  | { kind: 'none'; snapshot: NicheTopicSnapshot }
  | { kind: 'topics'; snapshot: NicheTopicSnapshot };

/** Pure canonical evaluation. This snapshot is an input identity, NOT dispatch authority. */
export function evaluateNicheTopics(canonicalContext: AiContext | null): NicheTopicEvaluation {
  if (!canonicalContext) return { kind: 'unavailable', reason: 'context_unavailable' };
  const interests = canonicalContext.sections.interests;
  const selection = interests.selection;
  // Storage-unavailable selection cannot authorize stale onboarding fallback.
  if (selection?.status === 'unavailable') return { kind: 'unavailable', reason: 'context_unavailable' };
  let labels: readonly string[];
  if (selection?.initialized) {
    if (selection.status === 'pending' || selection.status === 'active') return { kind: 'pending' };
    labels = selection.labels;
  } else if (interests.source !== 'absent') {
    // Preliminary/final values are usable without unrelated analysis completion.
    labels = interests.niches;
    if (labels.length === 0 && !['ready', 'empty', 'partial'].includes(interests.state)) {
      return interests.state === 'unavailable' ? { kind: 'unavailable', reason: 'context_unavailable' } : { kind: 'pending' };
    }
  } else {
    return interests.state === 'unavailable' ? { kind: 'unavailable', reason: 'context_unavailable' } : { kind: 'pending' };
  }

  const keywords: string[] = [];
  const seen = new Set<string>();
  for (const label of labels) {
    // Reuse the existing length/cap contract rather than establishing new limits.
    const valid = keywordsSchema.safeParse([label]);
    if (!valid.success || !buildKeywordClause(valid.data)) continue;
    const keyword = valid.data[0];
    const key = keyword.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    if (keywordsSchema.safeParse([...keywords, keyword]).success) keywords.push(keyword);
  }
  if (labels.length > 0 && keywords.length === 0) return { kind: 'unavailable', reason: 'context_unavailable' };
  const snapshot: NicheTopicSnapshot = {
    keywords,
    displayQuery: displayQuery(keywords),
    normalizedQuery: JSON.stringify(['home-topics-v1', 'home', 'latest', keywords]),
    contextFingerprint: canonicalContext.fingerprint,
    topicRevision: createHash('sha256').update(JSON.stringify(['home-topic-snapshot-v1',
      selection === null ? null : [selection.source, selection.initialized, selection.revision, selection.status, selection.labels],
      interests.source, interests.state, interests.niches, keywords.length === 0 ? 'settled-empty' : 'topics', keywords,
    ])).digest('hex'),
  };
  return keywords.length === 0 ? { kind: 'none', snapshot } : { kind: 'topics', snapshot };
}

/** Kernel must evaluate and handle pending/unavailable/none BEFORE calling the source. */
export class NicheSourcePreconditionError extends Error {
  constructor(public readonly reason: 'context_scope' | 'topics_required') {
    super(`niche_source_precondition:${reason}`);
    this.name = 'NicheSourcePreconditionError';
  }
}

export function createNicheSourceAdapter(deps: {
  discover: Omit<DiscoverDeps, 'network'>;
  listHandledPostIds: (scope: RepliesScope) => Promise<readonly string[]>;
  reserveFeedsSearch: HomeInvocationStore['reserveFeedsSearch'];
}): HomeSourceAdapter<'niche'> {
  return async (input, { persistence }) => {
    if (input.context && (input.context.scope.userId !== input.scope.userId || input.context.scope.workspaceId !== input.scope.workspaceId)) {
      throw new NicheSourcePreconditionError('context_scope');
    }
    const evaluation = evaluateNicheTopics(input.context);
    if (evaluation.kind !== 'topics') throw new NicheSourcePreconditionError('topics_required');
    // Pure precondition evaluation has zero I/O. Orchestration reads the durable step FIRST.
    return await runHomeTopicDiscovery({ ...input, source: 'niche', snapshot: evaluation.snapshot }, { ...deps, persistence }) as Extract<SourcePage, { source: 'niche' }>;
  };
}
