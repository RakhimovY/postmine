import 'server-only';
import { UNPRICED_MERCHANT_RATE, type SpendProvider, type UnitKind } from './prices';
import { recordSpend } from './record';
import type { SpendAttribution } from './features';

/** Which provider request a hook is recording: provider, endpoint name, attribution and the unit it bills in. */
export interface RequestSpendMeta {
  provider: SpendProvider;
  operation: string;
  attribution: SpendAttribution;
  unitKind: UnitKind;
  /** Units billed by this request; one unless the unit is a measured quantity such as audio seconds. */
  units?: number;
}



export function recordRequestSpend(meta: RequestSpendMeta, outcome: 'ok' | 'failed'): void {
  recordSpend({
    provider: meta.provider,
    operation: meta.operation,
    attribution: meta.attribution,
    outcome,
    inputTokens: null,
    cachedInputTokens: null,
    outputTokens: null,
    units: meta.units ?? 1,
    unitKind: meta.unitKind,
    costUsd: null,
    priceRef: UNPRICED_MERCHANT_RATE,
  });
}

/**
 * Runs one provider call and records it exactly once, at the point the request is sent. `outcomeOf` maps a
 * settled result to ok/failed; a thrown error records `failed` and propagates unchanged.
 */
export async function spendCall<T>(
  meta: RequestSpendMeta,
  call: () => Promise<T>,
  outcomeOf: (value: T) => 'ok' | 'failed',
): Promise<T> {
  let value: T;
  try {
    value = await call();
  } catch (error) {
    recordRequestSpend(meta, 'failed');
    throw error;
  }
  recordRequestSpend(meta, outcomeOf(value));
  return value;
}

/** An HTTP request: ok for a 2xx response, failed for any other status or a transport error. */
export function spendRequest(meta: RequestSpendMeta, send: () => Promise<Response>): Promise<Response> {
  return spendCall(meta, send, (response) => (response.ok ? 'ok' : 'failed'));
}
