

import 'server-only';

import { generateObjectWithLadder } from '@/lib/adapt/generate-with-ladder';
import { readXConnectionView } from '@/lib/connections/x-connection-view';
import { logEvent, logWarn } from '@/lib/log';
import { createAdminSupabase } from '@/lib/services/supabase';
import { generalAiReady } from '@/lib/selfhost-jobs';

import type { Admin } from './db';
import {
  authorMemorySchema, buildMergePrompt, isMemoryDue, mergeCandidates, MERGE_POST_LIMIT,
  type MemoryPost, type MemoryRow, type MemoryScope,
} from './author-memory-core';

const MERGE_DEADLINE_MS = 20_000;

export type MemoryRefresh = 'not_due' | 'no_new_posts' | 'advanced' | 'merged';

/** The storage port. The Supabase adapter below is the only production implementation. */
export type MemoryStore = {
  readRow(scope: MemoryScope): Promise<MemoryRow | null>;
  /** Ascending. After null: the newest posts. After a cursor: the oldest posts newer than it. At most MERGE_POST_LIMIT. */
  readPostsAfter(scope: MemoryScope, after: string | null): Promise<MemoryPost[]>;
  writeRow(scope: MemoryScope, row: { memory: string; mergedThrough: string; updatedAt: string }): Promise<void>;
};

export async function mergeAuthorMemory(input: { workspaceId: string; currentMemory: string; posts: readonly MemoryPost[] }): Promise<string> {
  const { memory } = await generateObjectWithLadder({
    schema: authorMemorySchema,
    prompt: buildMergePrompt(input.currentMemory, input.posts),
    maxOutputTokens: 1200,
    abortSignal: AbortSignal.timeout(MERGE_DEADLINE_MS),
    spend: { feature: 'author_memory', userId: null, workspaceId: input.workspaceId },
  });
  return memory.trim();
}

/**
 * One daily refresh. Not due: nothing is read or written. No posts after the cursor: nothing is written and
 * nothing is logged. Posts that all fail the statement filter advance the cursor without an LLM call.
 */
export async function refreshAuthorMemory(
  store: MemoryStore,
  input: MemoryScope & { now: string; dayStart: string },
  merge: typeof mergeAuthorMemory = mergeAuthorMemory,
): Promise<MemoryRefresh> {
  const row = await store.readRow(input);
  if (!isMemoryDue(row?.updatedAt ?? null, input.dayStart)) return 'not_due';
  const posts = await store.readPostsAfter(input, row?.mergedThrough ?? null);
  const newest = posts.at(-1);
  if (!newest) return 'no_new_posts';

  const candidates = mergeCandidates(posts);
  const currentMemory = row?.memory ?? '';
  const memory = candidates.length > 0
    ? await merge({ workspaceId: input.workspaceId, currentMemory, posts: candidates })
    : currentMemory;
  await store.writeRow(input, { memory, mergedThrough: newest.createdAt, updatedAt: input.now });
  logEvent('author-memory', candidates.length > 0 ? 'merged' : 'advanced', {
    workspaceId: input.workspaceId, posts: posts.length, statements: candidates.length, chars: memory.length,
  });
  return candidates.length > 0 ? 'merged' : 'advanced';
}

type OwnPostRow = { created_at: string; kind: MemoryPost['kind']; text: string; text_complete: boolean | null };

export function supabaseMemoryStore(admin: Admin): MemoryStore {
  return {
    async readRow({ workspaceId, xUserId }) {
      const { data, error } = await admin.from('x_author_memory')
        .select('memory, merged_through, updated_at')
        .eq('workspace_id', workspaceId)
        .eq('x_user_id', xUserId)
        .maybeSingle();
      if (error) throw new Error(`x_author_memory read failed: ${error.message}`);
      return data ? { memory: data.memory, mergedThrough: data.merged_through, updatedAt: data.updated_at } : null;
    },
    async readPostsAfter({ workspaceId, xUserId }, after) {
      const base = admin.from('x_own_posts')
        .select('created_at, kind, text, text_complete')
        .eq('workspace_id', workspaceId)
        .eq('x_user_id', xUserId);
      const { data, error } = after
        ? await base.gt('created_at', after).order('created_at', { ascending: true }).limit(MERGE_POST_LIMIT)
        : await base.order('created_at', { ascending: false }).limit(MERGE_POST_LIMIT);
      if (error) throw new Error(`x_own_posts read failed: ${error.message}`);
      const rows = (data ?? []) as OwnPostRow[];
      const ordered = after ? rows : rows.reverse();
      return ordered.map((row) => ({ createdAt: row.created_at, kind: row.kind, text: row.text, textComplete: row.text_complete }));
    },
    async writeRow({ workspaceId, xUserId }, row) {
      const { error } = await admin.from('x_author_memory').upsert({
        workspace_id: workspaceId,
        x_user_id: xUserId,
        memory: row.memory,
        merged_through: row.mergedThrough,
        updated_at: row.updatedAt,
      }, { onConflict: 'workspace_id,x_user_id' });
      if (error) throw new Error(`x_author_memory write failed: ${error.message}`);
    },
  };
}

/** The scheduler's daily hook. Failures are logged and never change the account's refresh outcome. */
export async function refreshAuthorMemoryDaily(admin: Admin, scope: MemoryScope, dayStart: string): Promise<void> {
  if (!generalAiReady()) return;
  try {
    await refreshAuthorMemory(supabaseMemoryStore(admin), { ...scope, now: new Date().toISOString(), dayStart });
  } catch (error) {
    logWarn('author-memory', 'refresh_failed', { workspaceId: scope.workspaceId, error: error instanceof Error ? error.name : 'unknown' });
  }
}

/** The memory text the prompts quote, or null. Fail-soft: a read error drops the memory line, never the generation. */
export async function readAuthorMemoryForScope(input: { userId: string; workspaceId: string }): Promise<string | null> {
  try {
    const connection = await readXConnectionView(input.userId, input.workspaceId);
    if (!connection?.externalUserId) return null;
    const row = await supabaseMemoryStore(createAdminSupabase()).readRow({
      workspaceId: input.workspaceId,
      xUserId: connection.externalUserId,
    });
    return row?.memory.trim() ? row.memory : null;
  } catch (error) {
    logWarn('author-memory', 'read_failed', { workspaceId: input.workspaceId, error: error instanceof Error ? error.name : 'unknown' });
    return null;
  }
}
