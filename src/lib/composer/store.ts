import 'server-only';
import { createHash } from 'node:crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import { createAdminSupabase } from '@/lib/services/supabase';
import { persistedChatTurnSchema, type ChatTurn, type Direction } from '@/lib/agents/content-contracts';
import { resolveTweetId } from '@/lib/platforms/x/web-intent';
import {
  sourceCardFromDonor,
  sourceCardFromOpportunity,
  toBookmarkSourceCard,
  type ComposerRecommendationCard,
  type SourceCardModel,
  type SourceCardResolution,
} from '@/lib/agents/source-card';
import type { AgentFeedItem, OpportunitySource } from '@/lib/agents/types';
import type { BookmarkRow } from '@/lib/sources/bookmarks/types';
import {
  parseComposerAttachmentSourceSnapshot,
  type ComposerAttachmentSourceSnapshot,
  type ComposerReplyTarget,
  type StoredComposerAttachment,
} from './attachments';
import { readLegacyReadyPosts } from './legacy-ready-post';
import type { SupportedLanguageTag } from '@/lib/text/language-tags';

export interface ComposerCard {
  postId?: string | null;
  id: string;
  content: string;
  revision: number;
  direction: string | null;
  provenance: unknown;
  engagedAt: string | null;
  manuallyPublishedAt: string | null;
  artifactLanguage: SupportedLanguageTag | null;
  languageDirectiveQuote: string | null;
}
/** `cardId` is the legacy card this turn produced; durable Post results resolve through `posts`. */
export interface StoredComposerTurn { id: string; role: 'user' | 'assistant'; authoredBy?: 'user' | null; content: string; turn?: ChatTurn; createdAt: string;   requestId?: string | null; /** Only an explicitly adapted opportunity uses post-family presentation. */ composerOperation?: 'adapt_voice'; cardId: string | null; postId?: string | null; revision?: number | null; attachments: Array<StoredComposerAttachment & { card?: SourceCardResolution }>; recommendationCards?: ComposerRecommendationCard[]; replyTarget?: ComposerReplyTarget | null;   publication?: PersistedPublication }
type OpportunityCardRow = { id: string; content: string | null; source_external_id: string | null; platform: string | null; source_thread: AgentFeedItem['sourceThread']; author_name: string | null; author_avatar_url?: string | null; author_verified?: boolean | null; like_count?: number | null; reply_count?: number | null; view_count?: number | null };

const DONOR_READ_CHUNK = 100;
type DonorProjectionRow = {
  x_post_id: string; post_text: string | null; direction: Direction; author_username: string | null; author_name: string | null;
  author_avatar_url: string | null; author_verified: boolean | null; post_url: string | null; posted_at: string | null;
  metrics_snapshot: { impression_count?: number; like_count?: number; reply_count?: number } | null;
};
const donorCard = (id: string, row: DonorProjectionRow) => sourceCardFromDonor({
  id,
  text: row.post_text ?? '',
  name: row.author_name,
  authorUsername: row.author_username,
  avatarUrl: row.author_avatar_url,
  verified: row.author_verified === true,
  created_at: row.posted_at,
  url: row.post_url,
  metrics: row.metrics_snapshot ?? {},
});
const opportunityCard = (row: OpportunityCardRow, text: string) => sourceCardFromOpportunity({
  id: row.id,
  sourceExternalId: row.source_external_id,
  source: (row.platform === 'reddit' || row.platform === 'hn' || row.platform === 'threads' ? row.platform : 'x') as OpportunitySource,
  sourceThread: row.source_thread ? { ...row.source_thread, snippet: text } : null,
  authorName: row.author_name,
  authorAvatarUrl: row.author_avatar_url ?? null,
  authorVerified: row.author_verified ?? null,
  likeCount: row.like_count ?? null,
  replyCount: row.reply_count ?? null,
  viewCount: row.view_count ?? null,
});
/** A fact has no author, metrics or permalink; its subject stands in as the identity line. */
const factCard = (fact: { id: string; value?: string; subject_key?: string }): SourceCardModel => ({
  id: fact.id, platform: 'x', authorName: fact.subject_key ?? null, authorHandle: null, avatarUrl: null,
  verified: false, publishedAt: null, text: fact.value ?? '', permalink: null, metrics: {},
});

type OpportunityTargetRow = { id: string; content: string | null; source_external_id: string | null; platform: string | null; source_thread: { url?: string | null; authorUsername?: string | null } | null; author_name: string | null };
type ComposerAttachmentRow = { kind: StoredComposerAttachment['kind']; ref: string; ordinal: number; source_snapshot?: unknown;
    source_revision?: number | null };


export type ComposerTurnRow = { id: string; user_id?: string; role: string; authored_by?: 'user' | null; content: string; created_at: string; pinned_card_id: string | null; post_id?: string | null; draft_revision?: number | null; draft_parent_turn_id?: string | null; idempotency_key?: string | null; composer_operation?: 'adapt_voice' | null; composer_turn_attachments: ComposerAttachmentRow[] | null };
type CurrentComposerPostRow = { id: string; source_chat_turn_id: string | null; source_text: string; draft_revision: number };



export type PersistedPublication = { url: string | null; publishedAt: string | null };

/** The narrow admin surface this reader needs; the thread already holds one client. */
type ThreadAdminClient = Pick<SupabaseClient, 'from'>;

async function readPublishedTargets(
  admin: ThreadAdminClient,
  postIds: readonly string[],
): Promise<Map<string, PersistedPublication>> {
  const { data, error } = await admin.from('post_targets')
    .select('post_id,permalink,published_at')
    .eq('status', 'published')
    .in('post_id', [...postIds]);
  if (error) throw new Error(`composer publications read failed: ${error.message}`);
  const byPost = new Map<string, PersistedPublication>();
  for (const row of (data ?? []) as Array<{ post_id: string; permalink: string | null; published_at: string | null }>) {
    byPost.set(row.post_id, { url: row.permalink ?? null, publishedAt: row.published_at ?? null });
  }
  return byPost;
}

export async function readComposerConversationRows(workspaceId: string, projectId: string, conversationId: string): Promise<ComposerTurnRow[]> {
  const { data, error } = await createAdminSupabase().from('project_chat_turns').select('id,user_id,role,authored_by,content,created_at,pinned_card_id,post_id,draft_revision,draft_parent_turn_id,idempotency_key,composer_operation,composer_turn_attachments(kind,ref,ordinal,source_snapshot,source_revision)')
    .eq('workspace_id', workspaceId).eq('project_id', projectId).eq('conversation_id', conversationId)
    .in('role', ['user', 'assistant']).order('created_at', { ascending: true }).order('id', { ascending: true });
  if (error) throw new Error(`composer thread read failed: ${error.message}`);
  return (data ?? []) as ComposerTurnRow[];
}

export async function loadComposerCard(workspaceId: string, projectId: string, cardId: string): Promise<ComposerCard | null> {
  const [data] = await readLegacyReadyPosts(createAdminSupabase(), { workspaceId, projectId, ids: [cardId] });
  if (!data) return null;
  return {
    id: data.id,
    content: data.content ?? '',
    revision: data.draft_revision ?? 0,
    direction: data.direction ?? null,
    provenance: data.source_thread,
    engagedAt: data.engaged_at ?? null,
    manuallyPublishedAt: data.manually_published_at ?? null,
    artifactLanguage: null,
    languageDirectiveQuote: null,
  };
}







export async function loadComposerThread(workspaceId: string, projectId: string, conversationId: string, userId?: string): Promise<StoredComposerTurn[]> {
  const admin = createAdminSupabase();
  const data = await readComposerConversationRows(workspaceId, projectId, conversationId);
  const postIds = [...new Set(data.flatMap((row) => row.post_id ? [row.post_id] : []))];
  const currentPosts = postIds.length
    ? await admin.from('posts').select('id,source_chat_turn_id,source_text,draft_revision')
        .eq('workspace_id', workspaceId).eq('project_id', projectId).eq('conversation_id', conversationId).in('id', postIds)
    : { data: [], error: null };
  if (currentPosts.error) throw new Error(`composer posts read failed: ${currentPosts.error.message}`);
  const currentPostById = new Map(((currentPosts.data ?? []) as CurrentComposerPostRow[]).map((post) => [post.id, post]));
  

  const publicationByPost = postIds.length
    ? await readPublishedTargets(admin, postIds)
    : new Map<string, PersistedPublication>();
  /** Absent when this turn owns no post, or when its post was never published. */
  const publicationOf = (postId: string | null): { publication?: PersistedPublication } => {
    const publication = postId ? publicationByPost.get(postId) : undefined;
    return publication ? { publication } : {};
  };
  const parsedTurns = new Map<string, ChatTurn>();
  for (const row of data) {
    if (row.role !== 'assistant') continue;
    try {
      const parsed = persistedChatTurnSchema.safeParse(JSON.parse(row.content));
      if (parsed.success) parsedTurns.set(row.id, parsed.data);
    } catch {
      // Legacy plain-text assistant rows intentionally remain readable without structured data.
    }
  }
  const allAttachments = data.flatMap((row) => row.composer_turn_attachments ?? []);
  const conversationUserId = userId ?? data.find((row) => row.user_id)?.user_id;
  const recommendationRefs = [...parsedTurns.values()].flatMap((turn) => turn.recommendations ?? []);
  const factRefs = [...new Set(allAttachments.filter((attachment) => attachment.kind === 'fact').map((attachment) => attachment.ref))];
  const draftRefs = [...new Set(allAttachments.filter((attachment) => attachment.kind === 'own_draft').map((attachment) => attachment.ref))];
  const attachedOpportunityRefs = [...new Set(allAttachments.filter((attachment) => attachment.kind === 'opportunity').map((attachment) => attachment.ref))];
  const bookmarkRefs = [...new Set(allAttachments.filter((attachment) => attachment.kind === 'bookmark').map((attachment) => attachment.ref))];
  const opportunityRefs = [...new Set([
    ...attachedOpportunityRefs,
    ...recommendationRefs.filter((item) => item.kind === 'opportunity').map((item) => item.ref),
  ])];
  const donorRefs = [...new Set([
    ...allAttachments.filter((attachment) => attachment.kind === 'donor_post').map((attachment) => attachment.ref),
    ...recommendationRefs.filter((item) => item.kind === 'donor_post').map((item) => item.ref),
  ])];
  const [facts, drafts, opportunities, bookmarks] = await Promise.all([
    factRefs.length ? admin.from('project_facts').select('id,value,subject_key,status').eq('workspace_id', workspaceId).eq('project_id', projectId).in('id', factRefs) : Promise.resolve({ data: [], error: null }),
    readLegacyReadyPosts(admin, { workspaceId, projectId, ids: draftRefs }),
    opportunityRefs.length ? admin.from('agents_feed').select('id,content,source_external_id,platform,source_thread,author_name,author_avatar_url,author_verified,like_count,reply_count,view_count').eq('workspace_id', workspaceId).eq('project_id', projectId).eq('type', 'opportunity').in('id', opportunityRefs) : Promise.resolve({ data: [], error: null }),
    bookmarkRefs.length && conversationUserId ? admin.from('x_bookmarks').select('*').eq('workspace_id', workspaceId).eq('user_id', conversationUserId).in('id', bookmarkRefs) : Promise.resolve({ data: [], error: null }),
  ]);
  if (facts.error) throw new Error(`composer attachment facts read failed: ${facts.error.message}`);
  if (opportunities.error) throw new Error(`composer attachment opportunities read failed: ${opportunities.error.message}`);
  if (bookmarks.error) throw new Error(`composer attachment bookmarks read failed: ${bookmarks.error.message}`);
  const bookmarkById = new Map(((bookmarks.data ?? []) as BookmarkRow[]).map((row) => [row.id, row]));
  const availableFacts = new Set((facts.data ?? []).filter((row) => row.status === 'active').map((row) => row.id));
  const availableDrafts = new Set(drafts.map((row) => row.id));
  const availableOpportunities = new Set((opportunities.data ?? []).map((row) => row.id));
  // The owned opportunity supplies a reply destination by default, but a typed Adapt user turn
  // turns that same source into a standalone Post. Project the target per turn below, not per thread.
  const attachedOpportunityRefSet = new Set(attachedOpportunityRefs);
  const opportunityRow = ((opportunities.data ?? []) as OpportunityTargetRow[])
    .find((row) => attachedOpportunityRefSet.has(row.id)) ?? null;
  const opportunitySnapshot = allAttachments
    .filter((attachment) => attachment.kind === 'opportunity' && attachedOpportunityRefSet.has(attachment.ref))
    .map((attachment) => parseComposerAttachmentSourceSnapshot(attachment.source_snapshot, attachment))
    .find((snapshot): snapshot is Extract<ComposerAttachmentSourceSnapshot, { kind: 'opportunity' }> =>
      snapshot?.kind === 'opportunity'
    ) ?? null;
  const sourceUrl = typeof opportunityRow?.source_thread?.url === 'string' && opportunityRow.source_thread.url.trim() ? opportunityRow.source_thread.url : null;
  const replyTarget: ComposerReplyTarget | null = opportunityRow ? {
    url: sourceUrl,
    tweetId: opportunityRow.platform === 'x' || /^\d{1,30}$/.test(opportunityRow.source_external_id ?? '') ? resolveTweetId(opportunityRow.source_external_id ?? null, sourceUrl) : null,
    authorHandle: typeof opportunityRow.source_thread?.authorUsername === 'string' && opportunityRow.source_thread.authorUsername.trim() ? opportunityRow.source_thread.authorUsername : null,
    authorName: opportunityRow.author_name?.trim() ? opportunityRow.author_name : null,
  } : opportunitySnapshot?.replyTarget ?? null;
  

   
   
  const donorPosts = new Map<string, DonorProjectionRow>();
  if (donorRefs.length) {
    const chunks = Array.from({ length: Math.ceil(donorRefs.length / DONOR_READ_CHUNK) }, (_, index) =>
      donorRefs.slice(index * DONOR_READ_CHUNK, (index + 1) * DONOR_READ_CHUNK));
    const reads = await Promise.all(chunks.map((refs) => admin.from('donor_post_pool')
      .select('x_post_id,post_text,direction,author_username,author_name,author_avatar_url,author_verified,post_url,posted_at,metrics_snapshot')
      .in('x_post_id', refs)));
    for (const read of reads) {
      if (read.error) throw new Error(`composer donor projection read failed: ${read.error.message}`);
      for (const row of (read.data ?? []) as DonorProjectionRow[]) donorPosts.set(row.x_post_id, row);
    }
  }
  const factById = new Map((facts.data ?? []).map((row) => [row.id, row as {
    id: string; value?: string; subject_key?: string; status: 'active' | 'superseded' | 'retracted';
  }]));
  const opportunityById = new Map(((opportunities.data ?? []) as OpportunityCardRow[]).map((row) => [row.id, row]));
  const snapshotByKey = new Map<string, ComposerAttachmentSourceSnapshot>();
  for (const attachment of allAttachments) {
    const snapshot = parseComposerAttachmentSourceSnapshot(attachment.source_snapshot, attachment);
    if (snapshot) snapshotByKey.set(`${attachment.kind}\0${attachment.ref}`, snapshot);
  }
  const cardFor = (attachment: { kind: string; ref: string }): SourceCardResolution | undefined => {
    const snapshot = snapshotByKey.get(`${attachment.kind}\0${attachment.ref}`);
    if (attachment.kind === 'donor_post') {
      const post = donorPosts.get(attachment.ref);
      if (post) return { state: 'ready', card: donorCard(attachment.ref, post) };
      return snapshot?.kind === 'donor_post'
        ? { state: 'ready', card: snapshot.card }
        : { state: 'unavailable' };
    }
    if (attachment.kind === 'bookmark') {
      const bookmark = bookmarkById.get(attachment.ref);
      if (bookmark) return { state: 'ready', card: toBookmarkSourceCard(bookmark) };
      return snapshot?.kind === 'bookmark'
        ? {
            state: 'ready',
            card: {
              ...snapshot.card,
              attachmentRef: snapshot.ref,
              kind: 'bookmark',
              media: snapshot.media,
            },
          }
        : { state: 'unavailable' };
    }
    if (attachment.kind === 'opportunity') {
      const row = opportunityById.get(attachment.ref);
      if (!row) {
        return snapshot?.kind === 'opportunity'
          ? { state: 'ready', card: snapshot.card }
          : { state: 'unavailable' };
      }
      const text = typeof row.source_thread?.snippet === 'string' && row.source_thread.snippet.trim()
        ? row.source_thread.snippet
        : donorPosts.get(row.source_external_id ?? '')?.post_text ?? '';
      if (text) return { state: 'ready', card: opportunityCard(row, text) };
      return snapshot?.kind === 'opportunity'
        ? { state: 'ready', card: snapshot.card }
        : { state: 'reference' };
    }
    if (attachment.kind === 'fact') {
      const fact = factById.get(attachment.ref);
      return fact?.value ? { state: 'ready', card: factCard(fact) } : { state: 'unavailable' };
    }
    return undefined;
  };

  let activeOperation: 'adapt_voice' | null = null;
  return data.map((row) => {
    const attachments = [...(row.composer_turn_attachments ?? [])]
      .sort((a, b) => a.ordinal - b.ordinal)
      .map((attachment) => {
        const sourceSnapshot = parseComposerAttachmentSourceSnapshot(
          attachment.source_snapshot,
          attachment,
        );
        return {
          kind: attachment.kind,
          ref: attachment.ref,
          ordinal: attachment.ordinal,
          sourceSnapshot,
          available: attachment.kind === 'fact'
            ? availableFacts.has(attachment.ref)
            : attachment.kind === 'opportunity'
              ? availableOpportunities.has(attachment.ref) || sourceSnapshot?.kind === 'opportunity'
              : attachment.kind === 'donor_post'
                ? donorPosts.has(attachment.ref) || sourceSnapshot?.kind === 'donor_post'
                : attachment.kind === 'bookmark'
                  ? bookmarkById.has(attachment.ref) || sourceSnapshot?.kind === 'bookmark'
                  : availableDrafts.has(attachment.ref),
          ...(attachment.kind === 'fact' && factById.has(attachment.ref)
            ? { factStatus: factById.get(attachment.ref)!.status }
            : {}),
          card: cardFor(attachment),
        };
      });
    const cardId = row.role === 'assistant' ? row.pinned_card_id ?? null : null;
    if (row.role !== 'assistant') {
      activeOperation = row.composer_operation === 'adapt_voice' ? 'adapt_voice' : null;
      return { id: row.id, role: 'user' as const, content: row.content, createdAt: row.created_at, requestId: row.idempotency_key ?? null, cardId: null, attachments, replyTarget: activeOperation ? null : replyTarget, ...(activeOperation ? { composerOperation: activeOperation } : {}) };
    }
    const storedTurn = parsedTurns.get(row.id);
    const currentPost = row.post_id ? currentPostById.get(row.post_id) : undefined;
    const currentPostRevision = currentPost?.source_chat_turn_id === row.id ? currentPost : undefined;
    const postId = currentPost?.id ?? row.post_id ?? null;
    const revision = currentPostRevision?.draft_revision ?? row.draft_revision ?? null;
    const turn = storedTurn?.draftProposal && currentPostRevision
      ? { ...storedTurn, draftProposal: { ...storedTurn.draftProposal, content: currentPostRevision.source_text } }
      : storedTurn;
    if (!turn) return { id: row.id, role: 'assistant' as const, authoredBy: row.authored_by ?? null, content: row.content, createdAt: row.created_at, requestId: row.idempotency_key ?? null, cardId, postId, revision, attachments, replyTarget: activeOperation ? null : replyTarget, ...publicationOf(postId) };
    const recommendationCards = (turn.recommendations ?? []).flatMap((recommendation) => {
      const resolution = cardFor(recommendation);
      return resolution?.state === 'ready'
        ? [{ kind: recommendation.kind, ref: recommendation.ref, card: { ...resolution.card, attachmentRef: recommendation.ref } }]
        : [];
    });
    return { id: row.id, role: 'assistant' as const, authoredBy: row.authored_by ?? null, content: turn.text, turn, createdAt: row.created_at, requestId: row.idempotency_key ?? null, cardId, postId, revision, attachments, recommendationCards, replyTarget: activeOperation ? null : replyTarget, ...publicationOf(postId) };
  });
}

/**
 * Allowlisted Postgres SQLSTATE or PostgREST code. This predicate answers only "is this code safe
 * to put in a log line", never "did the database decide".
 */
export const SAFE_DB_ERROR_CODE = /^(?:[0-9A-Z]{5}|PGRST\d{3})$/;



const TRANSIENT_DB_ERROR_CODE = /^PGRST00[0-3]$/;

/**
 * A code that proves the database REACHED A DECISION: SQLSTATE shaped, or a PostgREST code outside
 * the connection group. Safe-to-log is deliberately a different question, so widening one never
 * silently widens the other.
 */
export function isDurableCommitDecision(code: unknown): code is string {
  return typeof code === 'string'
    && SAFE_DB_ERROR_CODE.test(code)
    && !TRANSIENT_DB_ERROR_CODE.test(code);
}



export class ComposerCommitRejection extends Error {
  constructor(message: string, readonly code: string) {
    super(message);
    this.name = 'ComposerCommitRejection';
  }
}

export type CommitAssistantTurnResult = {
  outcome: 'recorded' | 'updated' | 'duplicate';
  turnId: string;
  card: null;
  revision: number | null;
  content: string | null;
};

export async function commitAssistantTurn(input: {
  userId: string;
  projectId: string;
  workspaceId: string;
  conversationId: string;
  turn: ChatTurn;
  idempotencyKey: string;
  attempt?: number;
  leaseToken?: string;
  baseDraftTurnId?: string | null;
  imageRevision?: number;
}): Promise<CommitAssistantTurnResult> {
  const draft = input.turn.draftProposal;
  const mode = !draft ? 'no_draft' : draft.mode;
  if (draft?.mode === 'update' && !input.baseDraftTurnId) {
    throw new Error('composer completion update requires the pinned draft turn');
  }
  const draftContent = draft?.content ?? null;
  const { data, error } = await createAdminSupabase().rpc('commit_composer_generation', {
    p_user_id: input.userId,
    p_workspace_id: input.workspaceId,
    p_project_id: input.projectId,
    p_conversation_id: input.conversationId,
    p_request_id: input.idempotencyKey,
    p_attempt_number: input.attempt ?? 1,
    p_lease_token: input.leaseToken ?? input.userId,
    p_turn_content: JSON.stringify(input.turn),
    p_mode: mode,
    p_expected_draft_turn_id: draft?.mode === 'update' ? input.baseDraftTurnId : null,
    p_expected_revision: draft?.mode === 'update' ? draft.baseRevision : draft?.mode === 'create' ? -1 : null,
    p_draft_content: draftContent,
    p_content_hash: draftContent
      ? createHash('sha256').update(draftContent, 'utf8').digest('hex')
      : null,
    p_image_revision: input.imageRevision ?? null,
    p_image_ids: input.turn.imageAssetIds ?? null,
  });
  if (error) {
    const message = `composer completion commit failed: ${error.message}`;
    // Only a code proving the database DECIDED is terminal. A code-less code, a transport
    // failure supabase-js surfaced through `error`, or a connection-group PostgREST code that
    // fired before the RPC ran all stay retryable, so a lost acknowledgement reconciles on the
    // same idempotency key.
    throw isDurableCommitDecision(error.code)
      ? new ComposerCommitRejection(message, error.code)
      : new Error(message);
  }
  const row = data?.[0] as {
    outcome?: CommitAssistantTurnResult['outcome'];
    turn_id?: string | null;
    revision?: number | null;
    content?: string | null;
  } | undefined;
  // Deliberately NOT a `ComposerCommitRejection`: a successful call that carried no outcome row is
  // indistinguishable from a truncated or lost response, so it stays on the idempotent retry path.
  if (!row?.outcome || !row.turn_id) throw new Error('composer completion commit returned no outcome');
  return {
    outcome: row.outcome,
    turnId: row.turn_id,
    card: null,
    revision: row.revision ?? null,
    content: row.content ?? null,
  };
}
export async function saveComposerPostManualRevision(input: {
  userId: string;
  workspaceId: string;
  projectId: string;
  conversationId: string;
  postId: string;
  expectedRevision: number;
  text: string;
}): Promise<unknown> {
  const { data, error } = await createAdminSupabase().rpc('save_post_manual_revision', {
    p_user_id: input.userId,
    p_workspace_id: input.workspaceId,
    p_project_id: input.projectId,
    p_conversation_id: input.conversationId,
    p_post_id: input.postId,
    p_expected_revision: input.expectedRevision,
    p_text: input.text,
  });
  if (error) throw new Error(`composer manual save failed: ${error.message}`);
  return data;
}


export type ComposeIntent = 'whats_new' | 'case_result' | 'founder_update';



/** Read-only continuity helper retained for historical conversation source inspection. */

