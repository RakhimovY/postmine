import 'server-only';
import { logError } from '@/lib/log';
import { McpToolError } from './errors';
import { HISTORY_DEPTH, sameValue, type FieldName, type FieldValue } from './context-fields';
import { createAdminSupabase } from '@/lib/services/supabase';




export type HistorySource = 'agent' | 'restore';

export interface HistoryWrite {
  userId: string;
  projectId: string;
  keyId: string | null;
  entityKind: 'context' | 'product';
  entityId: string;
  field: FieldName;
  value: FieldValue;
  source: HistorySource;
}

export interface HistoryRow {
  id: string;
  entityKind: 'context' | 'product';
  entityId: string;
  field: FieldName;
  value: FieldValue;
  source: HistorySource;
  createdAt: string;
}

type DbRow = {
  id: string; entity_kind: 'context' | 'product'; entity_id: string; field: FieldName;
  value: FieldValue; source: HistorySource; created_at: string;
};

const COLUMNS = 'id, entity_kind, entity_id, field, value, source, created_at';

const toRow = (row: DbRow): HistoryRow => ({
  id: row.id, entityKind: row.entity_kind, entityId: row.entity_id, field: row.field,
  value: row.value, source: row.source, createdAt: row.created_at,
});

/**
 * Stores the previous value of each change, before the change is saved. A value already the newest stored version of its
 * field is not stored again, so repeated failed saves add nothing. An insert that fails is an error: the caller must not save.
 */
export async function recordContextHistory(writes: HistoryWrite[]): Promise<void> {
  const pending: HistoryWrite[] = [];
  for (const write of writes) {
    const [newest] = await listContextHistory(write);
    if (newest && sameValue(newest.value, write.value)) continue;
    pending.push(write);
  }
  if (pending.length === 0) return;
  const admin = createAdminSupabase();
  const inserted = await admin.from('context_history').insert(pending.map((write) => ({
    user_id: write.userId,
    project_id: write.projectId,
    key_id: write.keyId,
    entity_kind: write.entityKind,
    entity_id: write.entityId,
    field: write.field,
    value: write.value,
    source: write.source,
  })));
  if (inserted.error) throw new McpToolError('unavailable', 'PostMine could not save the version history.', 'Nothing was changed. Try again in a minute.');
}

/**
 * Trims each field the saved writes touched to the newest HISTORY_DEPTH, after the save. Best effort: a failed trim is logged
 * and leaves older rows behind, which no read returns (listContextHistory and readContextVersion both cap at HISTORY_DEPTH).
 */
export async function trimContextHistory(writes: HistoryWrite[]): Promise<void> {
  const admin = createAdminSupabase();
  const seen = new Set<string>();
  for (const write of writes) {
    const key = `${write.projectId}|${write.entityKind}|${write.entityId}|${write.field}`;
    if (seen.has(key)) continue;
    seen.add(key);
    try {
      await trimHistory(admin, write);
    } catch (error) {
      logError('mcp', 'context_history_trim_failed', error, { projectId: write.projectId, entityId: write.entityId });
    }
  }
}

async function trimHistory(admin: ReturnType<typeof createAdminSupabase>, write: HistoryWrite): Promise<void> {
  const older = await admin.from('context_history').select('id')
    .eq('project_id', write.projectId).eq('entity_kind', write.entityKind).eq('entity_id', write.entityId).eq('field', write.field)
    .order('created_at', { ascending: false }).order('id', { ascending: false })
    .range(HISTORY_DEPTH, HISTORY_DEPTH + 1000).returns<{ id: string }[]>();
  if (older.error) throw new Error(`context_history trim read failed: ${older.error.message}`);
  const ids = (older.data ?? []).map((row) => row.id);
  if (ids.length === 0) return;
  const removed = await admin.from('context_history').delete().in('id', ids);
  if (removed.error) throw new Error(`context_history trim failed: ${removed.error.message}`);
}

/** The newest versions of one field of one entity, newest first. */
export async function listContextHistory(input: {
  userId: string; projectId: string; entityKind: 'context' | 'product'; entityId: string; field: FieldName;
}): Promise<HistoryRow[]> {
  const { data, error } = await createAdminSupabase().from('context_history').select(COLUMNS)
    .eq('user_id', input.userId).eq('project_id', input.projectId).eq('entity_kind', input.entityKind)
    .eq('entity_id', input.entityId).eq('field', input.field)
    .order('created_at', { ascending: false }).order('id', { ascending: false }).limit(HISTORY_DEPTH)
    .returns<DbRow[]>();
  if (error) throw new Error(`context_history list failed: ${error.message}`);
  return (data ?? []).map(toRow);
}

/**
 * One version of the owner's project that can still be restored: it must be among the newest HISTORY_DEPTH of its field.
 * Null when it is not theirs, or it is older (a row a failed trim left behind).
 */
export async function readContextVersion(input: { userId: string; projectId: string; versionId: string }): Promise<HistoryRow | null> {
  const { data, error } = await createAdminSupabase().from('context_history').select(COLUMNS)
    .eq('id', input.versionId).eq('user_id', input.userId).eq('project_id', input.projectId).maybeSingle<DbRow>();
  if (error) throw new Error(`context_history read failed: ${error.message}`);
  if (!data) return null;
  const row = toRow(data);
  const newest = await listContextHistory({ userId: input.userId, projectId: input.projectId, entityKind: row.entityKind, entityId: row.entityId, field: row.field });
  return newest.some((version) => version.id === row.id) ? row : null;
}
