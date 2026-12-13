import { logEvent, logWarn, type LogData } from '@/lib/log';

export type OAuthTerminalOutcome = 'completed' | 'partial' | 'failed' | 'degraded' | 'canceled';

/** Receives each terminal outcome after it is logged. Server callers pass their analytics emitter here. */
export type OAuthFinishTrack = (outcome: OAuthTerminalOutcome, code: string, data: LogData) => void;

/** One operation ID and one terminal line, even if a defensive caller tries to finish twice. */
export function createOAuthTerminalOperation(
  domain: 'oauth' | 'auth/callback',
  stage: string,
  base: LogData = {},
  track?: OAuthFinishTrack,
) {
  const operationId = crypto.randomUUID();
  const startedAt = Date.now();
  let finished = false;
  return {
    operationId,
    finish(outcome: OAuthTerminalOutcome, code: string, data: LogData = {}) {
      if (finished) return;
      finished = true;
      const payload = {
        ...base,
        ...data,
        operation_id: operationId,
        outcome,
        code,
        elapsed_ms: Math.max(0, Date.now() - startedAt),
      };
      if (outcome === 'completed') logEvent(domain, stage, payload);
      else logWarn(domain, stage, payload);
      track?.(outcome, code, data);
    },
  };
}
