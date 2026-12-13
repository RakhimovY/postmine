


import { logEvent, logWarn } from '@/lib/log';

import type { JevCallInfo } from './types';

export interface JevUsageRecord {
  /** Lowercase provider id, e.g. "typesafe". */
  provider: string;
  /** The pinned model id the call was made with. */
  model: string;
  inputTokens: number;
  outputTokens: number;
  requests: number;
  retries: number;
  /** Whether the call produced validated answers. */
  ok: boolean;
  /** Correlates records of one evaluation run. */
  traceId?: string;
}

export interface JevUsageSink {
  record(record: JevUsageRecord): void;
}

/** In-memory sink for tests and short-lived tooling. Never a ledger. */
export function createInMemoryJevUsageSink(): JevUsageSink & { records: JevUsageRecord[] } {
  const records: JevUsageRecord[] = [];
  return {
    records,
    record(record) {
      records.push(record);
    },
  };
}



export function logJevCall(
  call: Omit<JevCallInfo, 'index'>,
  context: { provider: string; model: string; outcome: string; runId?: string },
): void {
  const { id, ...totals } = call;
  const data = { callId: id, ...totals, ...context };
  if (context.outcome === 'ok') logEvent('jev', 'call', data);
  else logWarn('jev', 'call', data);
}
