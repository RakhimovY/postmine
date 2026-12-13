import { insertLlmCallMetricRow } from '@/lib/metrics/llm-call-metrics-writer';

/** The provider-attempt fields one metrics row keeps. Never prompt, target or output text. */
export type ModelAttemptTelemetry = {
  model: string;
  routerAttempt: number;
  inputTokens: number | null;
  outputTokens: number | null;
  reasoningTokens: number | null;
  cachedTokens: number | null;
  totalTokens: number | null;
  durationMs: number;
  terminalReason: string;
};

/**
 * One `llm_call_metrics` row per provider attempt, the composer agent's pattern (agent.ts). Awaited;
 * the writer itself never throws. `platform` names the feature (feeds_reply, home_prepare, composer_rewrite).
 */
export async function recordModelAttemptMetric(input: {
  workspaceId: string | null;
  platform: string;
  logPrefix: string;
  promptChars: number;
  attempt: number;
  telemetry: ModelAttemptTelemetry;
}): Promise<void> {
  const t = input.telemetry;
  await insertLlmCallMetricRow({
    workspace_id: input.workspaceId,
    platform: input.platform,
    model: t.model,
    rung: t.routerAttempt,
    input_tokens: t.inputTokens,
    output_tokens: t.outputTokens,
    reasoning_tokens: t.reasoningTokens,
    total_input_tokens: t.inputTokens,
    total_output_tokens: t.outputTokens,
    total_thought_tokens: t.reasoningTokens,
    total_cached_tokens: t.cachedTokens,
    total_tool_use_tokens: null,
    total_tokens: t.totalTokens,
    duration_ms: t.durationMs,
    timeout_hit: t.terminalReason === 'timeout',
    prompt_chars: input.promptChars,
    attempt: input.attempt,
    corrections: 0,
    error_name: t.terminalReason === 'completed' ? null : t.terminalReason,
    cache_hit: false,
  }, input.logPrefix);
}

/**
 * Wraps the existing telemetry sink. The sink runs FIRST and SYNCHRONOUSLY, exactly as before; the metadata
 * row is written alongside it only for a provider attempt (`googleAiCalls === 1`) and never delays or alters the
 * sink. The returned promise waits for both, so a caller that awaits the sink also awaits the row.
 */
export function withModelAttemptMetric<T extends ModelAttemptTelemetry & { googleAiCalls: 0 | 1 }>(
  sink: (telemetry: T) => void | Promise<void>,
  record: (telemetry: T) => Promise<void>,
): (telemetry: T) => Promise<void> {
  return (telemetry) => {
    const done = sink(telemetry);
    if (telemetry.googleAiCalls !== 1) return Promise.resolve(done);
    const written = record(telemetry).catch(() => undefined);
    return Promise.all([done, written]).then(() => undefined);
  };
}
