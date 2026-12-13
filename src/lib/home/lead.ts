import 'server-only';
import { createHash } from 'node:crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { AiContext } from '@/lib/ai-context/types';
import type { RepliesScope } from '@/lib/replies/store';
import type { DiscoverDeps } from '@/lib/feeds/discover';
import { runHomeTopicDiscovery, type LeadTopic } from '@/lib/feeds/discovery-cache';
import { buildKeywordClause, displayQuery } from '@/lib/feeds/query';
import { keywordsSchema } from '@/lib/feeds/store';
import type { HomeSourceAdapter, SourcePage } from './contract';
import type { HomeInvocationStore } from './store';
import type { NicheTopicSnapshot } from './niche';



export async function readLeadTopic(admin: SupabaseClient, context: AiContext):
  Promise<{ snapshot: NicheTopicSnapshot; lead: LeadTopic } | null> {
  const { data, error } = await admin.from('products')
    .select('name, host, url, description, problem, always_link, feed_keywords')
    .eq('project_id', context.scope.projectId).eq('is_main', true).maybeSingle();
  if (error) throw new Error('lead_product_read');
  if (!data) return null;
  const main = context.products.find((product) => product.main);
  if (!main || main.url !== data.url || main.name !== data.name || main.description !== data.description
    || main.problem !== data.problem || main.alwaysLink !== data.always_link) return null;
  const keywords = keywordsSchema.safeParse(data.feed_keywords ?? []);
  if (!keywords.success || keywords.data.length === 0 || !buildKeywordClause(keywords.data)) return null;
  const anchor = [data.description, data.problem].map((part) => part?.trim() ?? '').filter(Boolean).join('\n');
  if (!anchor) return null;
  const productName = data.name?.trim() || data.host;
  return {
    lead: { productName, anchor },
    snapshot: {
      keywords: keywords.data, displayQuery: displayQuery(keywords.data),
      normalizedQuery: JSON.stringify(['home-leads-v1', 'home', 'latest', keywords.data]),
      contextFingerprint: context.fingerprint,
      topicRevision: createHash('sha256').update(JSON.stringify(['home-lead-topic-v1', keywords.data, productName, anchor])).digest('hex'),
    },
  };
}

export function createLeadSourceAdapter(deps: {
  admin: SupabaseClient;
  discover: Omit<DiscoverDeps, 'network'>;
  listHandledPostIds: (scope: RepliesScope) => Promise<readonly string[]>;
  reserveFeedsSearch: HomeInvocationStore['reserveFeedsSearch'];
}): (...args: Parameters<HomeSourceAdapter<'lead'>>) => Promise<SourcePage | null> {
  return async (input, { persistence }) => {
    if (!input.context || input.context.scope.userId !== input.scope.userId || input.context.scope.workspaceId !== input.scope.workspaceId) return null;
    const topic = await readLeadTopic(deps.admin, input.context);
    if (!topic) return null;
    return runHomeTopicDiscovery({ ...input, source: 'lead', snapshot: topic.snapshot, lead: topic.lead },
      { discover: deps.discover, listHandledPostIds: deps.listHandledPostIds, reserveFeedsSearch: deps.reserveFeedsSearch, persistence });
  };
}
