import 'server-only';
import { logError } from '@/lib/log';
import { createAdminSupabase } from '@/lib/services/supabase';

 

export type McpWriteOutcome = 'ok' | 'partial' | 'error';

export interface McpWriteRecord {
  tool: string;
  targetIds: string[];
  outcome: McpWriteOutcome;
  errorCode?: string;
}

export interface McpActivityRow {
  id: string;
  keyId: string;
  tool: string;
  targetIds: string[];
  outcome: McpWriteOutcome;
  errorCode: string | null;
  createdAt: string;
}



export async function recordMcpWrite(call: { keyId: string | null; userId: string }, record: McpWriteRecord): Promise<void> {
  const { error } = await createAdminSupabase().from('mcp_audit').insert({
    user_id: call.userId,
    key_id: call.keyId,
    source: call.keyId === null ? 'chat' : 'key',
    tool: record.tool,
    target_ids: record.targetIds,
    outcome: record.outcome,
    error_code: record.errorCode ?? null,
  });
  if (error) logError('mcp', 'audit_failed', new Error(`mcp_audit insert failed: ${error.message}`), { tool: record.tool });
}

/** One key's recent writes, newest first. The key filter runs in the query, before the limit, so other keys' writes never crowd it out. */
export async function listMcpActivity(userId: string, keyId: string, limit = 50): Promise<McpActivityRow[]> {
  const { data, error } = await createAdminSupabase().from('mcp_audit')
    .select('id, key_id, tool, target_ids, outcome, error_code, created_at')
    .eq('user_id', userId).eq('key_id', keyId).order('created_at', { ascending: false }).limit(limit)
    .returns<{ id: string; key_id: string; tool: string; target_ids: string[]; outcome: McpWriteOutcome; error_code: string | null; created_at: string }[]>();
  if (error) throw new Error(`mcp_audit list failed: ${error.message}`);
  return (data ?? []).map((row) => ({
    id: row.id, keyId: row.key_id, tool: row.tool, targetIds: row.target_ids,
    outcome: row.outcome, errorCode: row.error_code, createdAt: row.created_at,
  }));
}
