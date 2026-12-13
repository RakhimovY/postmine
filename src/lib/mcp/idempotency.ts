import 'server-only';
import { createHash, randomUUID } from 'node:crypto';
import { logError } from '@/lib/log';
import { createAdminSupabase } from '@/lib/services/supabase';




/** A claim is kept, and its answer replayed, for this long. Only older rows are removed. */
export const IDEMPOTENCY_TTL_MS = 24 * 60 * 60_000;

export interface StoredClaim {
  tool: string;
  argsHash: string;
  status: 'in_progress' | 'done';
  outcome: 'ok' | 'error' | null;
  response: unknown;
}

export type IdempotencyClaim = { claimed: true; claimId: string } | { claimed: false; stored: StoredClaim };

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value).filter(([, item]) => item !== undefined).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${stableJson(item)}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

 
export function principalOf(call: { keyId: string | null; userId: string }): string {
  return call.keyId ?? `chat:${call.userId}`;
}

/** sha256 of the parsed arguments, keys sorted, idempotencyKey left out: the same call hashes the same way. */
export function argsHash(args: Record<string, unknown>): string {
  const body = { ...args };
  delete body.idempotencyKey;
  return createHash('sha256').update(stableJson(body)).digest('hex');
}

 
export function tokenClaimKey(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

/**
 * Claims the key, or returns the claim that holds it. Only rows older than 24 h are removed first; nothing else is
 * reclaimed.
 */
export async function claimMcpIdempotency(input: {
  keyId: string | null; userId: string; idempotencyKey: string; tool: string; argsHash: string;
}): Promise<IdempotencyClaim> {
  const admin = createAdminSupabase();
  const principal = principalOf(input);
  const expiredBefore = new Date(Date.now() - IDEMPOTENCY_TTL_MS).toISOString();
  const purged = await admin.from('mcp_idempotency').delete()
    .eq('principal', principal).eq('idempotency_key', input.idempotencyKey).lt('created_at', expiredBefore);
  if (purged.error) throw new Error(`mcp_idempotency purge failed: ${purged.error.message}`);

  const claimId = randomUUID();
  const inserted = await admin.from('mcp_idempotency').upsert({
    key_id: input.keyId,
    user_id: input.userId,
    idempotency_key: input.idempotencyKey,
    claim_id: claimId,
    tool: input.tool,
    args_hash: input.argsHash,
    status: 'in_progress',
  }, { onConflict: 'principal,idempotency_key', ignoreDuplicates: true }).select('principal').returns<{ principal: string }[]>();
  if (inserted.error) throw new Error(`mcp_idempotency claim failed: ${inserted.error.message}`);
  if ((inserted.data ?? []).length === 1) return { claimed: true, claimId };

  const found = await admin.from('mcp_idempotency').select('tool, args_hash, status, outcome, response')
    .eq('principal', principal).eq('idempotency_key', input.idempotencyKey)
    .maybeSingle<{ tool: string; args_hash: string; status: 'in_progress' | 'done'; outcome: 'ok' | 'error' | null; response: unknown }>();
  if (found.error) throw new Error(`mcp_idempotency read failed: ${found.error.message}`);
  // A row that vanished between the claim and this read is reported as still running: the caller retries.
  return {
    claimed: false,
    stored: found.data
      ? { tool: found.data.tool, argsHash: found.data.args_hash, status: found.data.status, outcome: found.data.outcome, response: found.data.response }
      : { tool: input.tool, argsHash: input.argsHash, status: 'in_progress', outcome: null, response: null },
  };
}

/**
 * Stores the answer of the claim that holds the key. Fenced to that claim id: a settle from any other claim changes
 * nothing. A failed settle is logged, not thrown: the write already happened, and an error here would tell the agent it
 * failed. The claim then stays in progress, which is the rule for an unsettled claim.
 */
export async function settleMcpIdempotency(input: {
  keyId: string | null; userId: string; idempotencyKey: string; claimId: string; outcome: 'ok' | 'error'; response: unknown;
}): Promise<void> {
  const { error } = await createAdminSupabase().from('mcp_idempotency')
    .update({ status: 'done', outcome: input.outcome, response: input.response })
    .eq('principal', principalOf(input)).eq('idempotency_key', input.idempotencyKey)
    .eq('claim_id', input.claimId).eq('status', 'in_progress');
  if (error) logError('mcp', 'idempotency_settle_failed', new Error(`mcp_idempotency settle failed: ${error.message}`));
}
