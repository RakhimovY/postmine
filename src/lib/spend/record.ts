import 'server-only';
import { after } from 'next/server';
import type { SupabaseClient } from '@supabase/supabase-js';
import { logWarn } from '@/lib/log';
import { createAdminSupabase } from '@/lib/services/supabase';
import type { SpendAttribution } from './features';
import type { SpendProvider, UnitKind } from './prices';

 
const SPEND_WRITE_TIMEOUT_MS = 2_000;

export interface SpendEventInput {
  provider: SpendProvider;
  operation: string;
  attribution: SpendAttribution;
  outcome: 'ok' | 'failed';
  inputTokens: number | null;
  cachedInputTokens: number | null;
  outputTokens: number | null;
  units: number | null;
  unitKind: UnitKind | null;
  /** null = unpriced (the table has no price for this call). Never 0 for an unknown price. */
  costUsd: number | null;
  priceRef: string | null;
   
  eventKey?: string;
}

type WriteFailure = 'unavailable' | 'timeout' | 'db_error';

/** Writes that had no request scope to hang on (scripts, unit tests). Drained by flushSpendWrites() only. */
const unscheduledWrites = new Set<Promise<void>>();

/**
 * Start one spend write and return at once. Model code never awaits it: a slow, failing or timing-out
 * sink cannot delay, change or retry a model call. Inside a request, route handler or server action scope
 * the write is handed to `after()`, which keeps the invocation alive until it settles. Outside such a
 * scope `after()` throws; the write then waits in a module-level set. Never throws. A failed or timed-out
 * write logs one allowlisted line and the event is lost (observability, not billing).
 */
export function recordSpend(event: SpendEventInput): void {
  const write = writeSpend(event);
  try {
    after(write);
  } catch {
    unscheduledWrites.add(write);
    void write.then(() => unscheduledWrites.delete(write));
  }
}

/**
 * Tests and CLIs only: resolves once every write that had no request scope has settled. Production code
 * never awaits spend writes, so it never calls this.
 */
export async function flushSpendWrites(): Promise<void> {
  while (unscheduledWrites.size > 0) await Promise.all(unscheduledWrites);
}

async function writeSpend(event: SpendEventInput): Promise<void> {
  let admin: SupabaseClient;
  try {
    admin = createAdminSupabase();
  } catch {
    logFailure(event, 'unavailable');
    return;
  }
  const signal = AbortSignal.timeout(SPEND_WRITE_TIMEOUT_MS);
  try {
    const row = {
      provider: event.provider,
      operation: event.operation,
      feature: event.attribution.feature,
      user_id: event.attribution.userId,
      workspace_id: event.attribution.workspaceId,
      outcome: event.outcome,
      input_tokens: event.inputTokens,
      cached_input_tokens: event.cachedInputTokens,
      output_tokens: event.outputTokens,
      units: event.units,
      unit_kind: event.unitKind,
      cost_usd: event.costUsd,
      price_ref: event.priceRef,
    };
    const write = event.eventKey
      ? admin.from('spend_events').upsert({ ...row, event_key: event.eventKey }, { onConflict: 'event_key', ignoreDuplicates: true })
      : admin.from('spend_events').insert(row);
    const { error } = await write.abortSignal(signal);
    if (error) logFailure(event, signal.aborted ? 'timeout' : 'db_error');
  } catch {
    logFailure(event, signal.aborted ? 'timeout' : 'db_error');
  }
}

/** One allowlisted line: provider, operation (a model id or X op), feature and error category only. */
function logFailure(event: SpendEventInput, category: WriteFailure): void {
  logWarn('spend', 'write_failed', {
    provider: event.provider,
    operation: event.operation,
    feature: event.attribution.feature,
    category,
  });
}
