import 'server-only';

import { randomUUID } from 'node:crypto';
import type { SupabaseClient } from '@supabase/supabase-js';

import { persistedChatTurnSchema } from '@/lib/agents/content-contracts';
import { contentHash } from '@/lib/agents/content-hash';
import { logEvent, logWarn } from '@/lib/log';
import { createAdminSupabase } from '@/lib/services/supabase';
import { readLegacyReadyPosts, type LegacyReadyPostRow } from '@/lib/composer/legacy-ready-post';

export type CanonicalPublicationSourceKind = 'agent_feed_card' | 'assistant_turn';
export type CanonicalPublicationMethod = 'manual_copy_open' | 'postmine_x';
export type PublicationWriteOutcome = 'created' | 'upgraded' | 'existing';
export type PublicationTerminalOutcome = 'completed' | 'partial' | 'failed' | 'degraded' | 'canceled';

export type PublicationMetrics = {
  views: number | null;
  likes: number | null;
  replies: number | null;
  reposts: number | null;
};

export type CanonicalPublication = {
  id: string;
  workspaceId: string;
  projectId: string;
  platform: 'x';
  canonicalSourceKind: CanonicalPublicationSourceKind;
  canonicalSourceId: string;
  cardId: string | null;
  assistantTurnId: string | null;
  contentSnapshot: string;
  contentHash: string;
  method: CanonicalPublicationMethod;
  manualCopyOpenAt: string | null;
  publishedAt: string;
  externallyVerified: boolean;
  publicationUrl: string | null;
  metrics: PublicationMetrics | null;
};

export type PublicationWrite = Omit<CanonicalPublication, 'id' | 'manualCopyOpenAt' | 'externallyVerified'> & {
  actorUserId: string;
};

type ResolvedPublicationDraft = Pick<
  CanonicalPublication,
  'canonicalSourceKind' | 'canonicalSourceId' | 'cardId' | 'assistantTurnId' | 'contentSnapshot' | 'contentHash'
>;

type PublicationSourceInput = {
  actorUserId: string;
  workspaceId: string;
  projectId: string;
  cardId?: string | null;
  assistantTurnId?: string | null;
};

type PublicationWriteResult =
  | { outcome: PublicationWriteOutcome; record: CanonicalPublication }
  | { outcome: 'content_conflict'; record: CanonicalPublication };

type PublicationTerminalData = {
  operationId: string;
  operation: CanonicalPublicationMethod;
  code: string;
  elapsedMs: number;
  actorUserId: string;
  workspaceId: string;
  projectId: string;
  canonicalSourceKind?: CanonicalPublicationSourceKind;
  canonicalSourceId?: string;
};

export type PublicationReadInput = {
  workspaceId: string;
  projectId: string;
  cardIds: readonly string[];
  assistantTurnIds: readonly string[];
};

export type PublicationStateDeps = {
  now: () => Date;
  operationId: () => string;
  monotonicNow?: () => number;
  terminal: (outcome: PublicationTerminalOutcome, data: PublicationTerminalData) => void;
  resolveDraft: (input: PublicationSourceInput) => Promise<ResolvedPublicationDraft>;
  write: (input: PublicationWrite) => Promise<PublicationWriteResult>;
  read: (input: PublicationReadInput) => Promise<CanonicalPublication[]>;
};

type PublicationRow = {
  id: string;
  workspace_id: string;
  project_id: string;
  platform: string;
  canonical_source_kind: CanonicalPublicationSourceKind;
  canonical_source_id: string;
  card_id: string | null;
  assistant_turn_id: string | null;
  content_snapshot: string;
  content_hash: string;
  publication_method: CanonicalPublicationMethod;
  manual_copy_open_at: string | null;
  published_at: string;
  externally_verified: boolean;
  publication_url: string | null;
  metrics: PublicationMetrics | null;
};

export class PublicationStateError extends Error {
  constructor(readonly code: 'source_not_found' | 'content_conflict' | 'storage_error' | 'invalid_publication_url') {
    super(code);
    this.name = 'PublicationStateError';
  }
}

const PUBLICATION_SELECT = [
  'id', 'workspace_id', 'project_id', 'platform', 'canonical_source_kind', 'canonical_source_id',
  'card_id', 'assistant_turn_id', 'content_snapshot', 'content_hash', 'publication_method',
  'manual_copy_open_at', 'published_at', 'externally_verified', 'publication_url', 'metrics',
].join(',');

function rowToPublication(row: PublicationRow): CanonicalPublication {
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    projectId: row.project_id,
    platform: 'x',
    canonicalSourceKind: row.canonical_source_kind,
    canonicalSourceId: row.canonical_source_id,
    cardId: row.card_id,
    assistantTurnId: row.assistant_turn_id,
    contentSnapshot: row.content_snapshot,
    contentHash: row.content_hash,
    method: row.publication_method,
    manualCopyOpenAt: row.manual_copy_open_at,
    publishedAt: row.published_at,
    externallyVerified: row.externally_verified,
    publicationUrl: row.publication_url,
    metrics: row.metrics,
  };
}

async function resolveDraft(admin: SupabaseClient, input: PublicationSourceInput): Promise<ResolvedPublicationDraft> {
  if (input.cardId) {
    let card: LegacyReadyPostRow | undefined;
    try {
      [card] = await readLegacyReadyPosts(admin, {
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        ids: [input.cardId],
      });
    } catch {
      throw new PublicationStateError('storage_error');
    }
    if (!card?.content || !card.publication_identity_id) throw new PublicationStateError('source_not_found');

    if (input.assistantTurnId) {
      const { data: alias, error: aliasError } = await admin.from('project_chat_turns')
        .select('id,pinned_card_id')
        .eq('id', input.assistantTurnId)
        .eq('user_id', input.actorUserId)
        .eq('workspace_id', input.workspaceId)
        .eq('project_id', input.projectId)
        .eq('role', 'assistant')
        .maybeSingle();
      if (aliasError) throw new PublicationStateError('storage_error');
      if (!alias || alias.pinned_card_id !== card.id) throw new PublicationStateError('source_not_found');
    }

    return {
      canonicalSourceKind: 'agent_feed_card',
      canonicalSourceId: card.publication_identity_id as string,
      cardId: card.id as string,
      assistantTurnId: input.assistantTurnId ?? null,
      contentSnapshot: card.content as string,
      contentHash: (card.content_hash as string | null) ?? contentHash(card.content as string),
    };
  }

  if (!input.assistantTurnId) throw new PublicationStateError('source_not_found');
  const { data: turn, error } = await admin.from('project_chat_turns')
    .select('id,content')
    .eq('id', input.assistantTurnId)
    .eq('user_id', input.actorUserId)
    .eq('workspace_id', input.workspaceId)
    .eq('project_id', input.projectId)
    .eq('role', 'assistant')
    .maybeSingle();
  if (error) throw new PublicationStateError('storage_error');
  if (!turn) throw new PublicationStateError('source_not_found');

  let parsed: unknown;
  try { parsed = JSON.parse(turn.content as string) as unknown; }
  catch { throw new PublicationStateError('source_not_found'); }
  const chatTurn = persistedChatTurnSchema.safeParse(parsed);
  if (!chatTurn.success || !chatTurn.data.draftProposal) throw new PublicationStateError('source_not_found');
  const snapshot = chatTurn.data.draftProposal.content;
  return {
    canonicalSourceKind: 'assistant_turn',
    canonicalSourceId: turn.id as string,
    cardId: null,
    assistantTurnId: turn.id as string,
    contentSnapshot: snapshot,
    contentHash: contentHash(snapshot),
  };
}

async function writePublication(admin: SupabaseClient, input: PublicationWrite): Promise<PublicationWriteResult> {
  const { data, error } = await admin.rpc('write_canonical_publication', {
    p_actor_user_id: input.actorUserId,
    p_workspace_id: input.workspaceId,
    p_project_id: input.projectId,
    p_platform: input.platform,
    p_canonical_source_kind: input.canonicalSourceKind,
    p_canonical_source_id: input.canonicalSourceId,
    p_card_id: input.cardId,
    p_assistant_turn_id: input.assistantTurnId,
    p_content_snapshot: input.contentSnapshot,
    p_content_hash: input.contentHash,
    p_publication_method: input.method,
    p_published_at: input.publishedAt,
    p_publication_url: input.publicationUrl,
    p_metrics: input.metrics,
  });
  if (error || !data || typeof data !== 'object') throw new PublicationStateError('storage_error');
  const payload = data as unknown as { outcome?: PublicationWriteResult['outcome']; record?: PublicationRow };
  if (!payload.outcome || !payload.record) throw new PublicationStateError('storage_error');
  return { outcome: payload.outcome, record: rowToPublication(payload.record) } as PublicationWriteResult;
}

async function readPublications(admin: SupabaseClient, input: PublicationReadInput): Promise<CanonicalPublication[]> {
  const cardIds = [...new Set(input.cardIds.filter(Boolean))];
  const turnIds = [...new Set(input.assistantTurnIds.filter(Boolean))];
  const queries: Array<PromiseLike<{ data: unknown; error: { code?: string } | null }>> = [];
  if (cardIds.length) {
    queries.push(admin.from('canonical_publications').select(PUBLICATION_SELECT)
      .eq('workspace_id', input.workspaceId).eq('project_id', input.projectId).in('card_id', cardIds));
  }
  if (turnIds.length) {
    queries.push(admin.from('canonical_publications').select(PUBLICATION_SELECT)
      .eq('workspace_id', input.workspaceId).eq('project_id', input.projectId).in('assistant_turn_id', turnIds));
  }
  if (!queries.length) return [];
  const results = await Promise.all(queries);
  if (results.some((result) => result.error)) throw new PublicationStateError('storage_error');
  const records = new Map<string, CanonicalPublication>();
  for (const result of results) {
    for (const row of (result.data ?? []) as PublicationRow[]) {
      records.set(row.id, rowToPublication(row));
    }
  }
  return [...records.values()];
}

function productionDeps(): PublicationStateDeps {
  const admin = createAdminSupabase();
  return {
    now: () => new Date(),
    operationId: randomUUID,
    monotonicNow: () => performance.now(),
    terminal: (outcome, data) => {
      if (outcome === 'completed') logEvent('publication', 'operation_terminal', { outcome, ...data });
      else logWarn('publication', 'operation_terminal', { outcome, ...data });
    },
    resolveDraft: (input) => resolveDraft(admin, input),
    write: (input) => writePublication(admin, input),
    read: (input) => readPublications(admin, input),
  };
}

function publicationUrl(value: string | null): string | null {
  if (!value) return null;
  try {
    const parsed = new URL(value);
    if (parsed.protocol === 'https:' || parsed.protocol === 'http:') return parsed.toString();
  } catch { /* mapped below */ }
  throw new PublicationStateError('invalid_publication_url');
}

async function recordPublication(
  input: PublicationSourceInput & {
    method: CanonicalPublicationMethod;
    publishedAt?: string;
    publicationUrl: string | null;
    metrics: PublicationMetrics | null;
  },
  deps: PublicationStateDeps,
): Promise<{ outcome: PublicationWriteOutcome; record: CanonicalPublication }> {
  const operationId = deps.operationId();
  const startedAt = deps.monotonicNow?.() ?? Date.now();
  let resolved: ResolvedPublicationDraft | undefined;
  try {
    resolved = await deps.resolveDraft(input);
    const result = await deps.write({
      actorUserId: input.actorUserId,
      workspaceId: input.workspaceId,
      projectId: input.projectId,
      platform: 'x',
      ...resolved,
      method: input.method,
      publishedAt: input.publishedAt ?? deps.now().toISOString(),
      publicationUrl: publicationUrl(input.publicationUrl),
      metrics: input.metrics,
    });
    if (result.outcome === 'content_conflict') throw new PublicationStateError('content_conflict');
    const code = input.method === 'manual_copy_open'
      ? result.outcome === 'created' ? 'manual_created' : 'manual_already_recorded'
      : result.outcome === 'created' ? 'direct_created' : result.outcome === 'upgraded' ? 'manual_upgraded' : 'direct_already_recorded';
    deps.terminal('completed', {
      operationId, operation: input.method, code,
      elapsedMs: Math.max(0, Math.round((deps.monotonicNow?.() ?? Date.now()) - startedAt)),
      actorUserId: input.actorUserId, workspaceId: input.workspaceId, projectId: input.projectId,
      canonicalSourceKind: resolved.canonicalSourceKind, canonicalSourceId: resolved.canonicalSourceId,
    });
    return result;
  } catch (error) {
    const code = error instanceof PublicationStateError ? error.code : 'storage_error';
    deps.terminal('failed', {
      operationId, operation: input.method, code,
      elapsedMs: Math.max(0, Math.round((deps.monotonicNow?.() ?? Date.now()) - startedAt)),
      actorUserId: input.actorUserId, workspaceId: input.workspaceId, projectId: input.projectId,
      canonicalSourceKind: resolved?.canonicalSourceKind, canonicalSourceId: resolved?.canonicalSourceId,
    });
    throw error instanceof PublicationStateError ? error : new PublicationStateError('storage_error');
  }
}



export function recordPostMineXPublication(
  input: PublicationSourceInput & {
    publishedAt: string;
    publicationUrl: string | null;
    metrics: PublicationMetrics | null;
  },
  deps: PublicationStateDeps = productionDeps(),
) {
  return recordPublication({ ...input, method: 'postmine_x' }, deps);
}

 


 

