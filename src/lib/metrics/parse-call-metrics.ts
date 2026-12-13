

import type { RungAttempt } from '@/lib/adapt/generate-with-ladder';
import { insertLlmCallMetricRow } from '@/lib/metrics/llm-call-metrics-writer';
import { logEvent } from '@/lib/log';

/** The parse stage a ladder call belongs to, stored in the free-text `platform` column. */
export type ParseOperation =
  | 'profile'
  | 'competitor_names'
  | 'competitor_rerank'
  | 'docs'
  | 'opportunity_planner';



export const QUALITY_REJECTED = 'quality_rejected';

/** Successful text response that hit its output-token cap and is therefore incomplete. */
export const FINISH_REASON_LENGTH = 'finish_reason:length';

export interface ParseCallMetric {
  workspace_id: string | null;
  /** The parse stage, stored in the free-text `platform` column. */
  platform: ParseOperation;
  model: string;
  rung: number;
  input_tokens: number | null;
  output_tokens: number | null;
  reasoning_tokens: number | null;
  duration_ms: number;
  timeout_hit: boolean;
  prompt_chars: number;
  attempt: number;
  corrections: number;
  error_name: string | null;
  cache_hit: boolean;
}

export interface ParseMetricContext {
  

  workspaceId: string | null;
  operation: ParseOperation;
  /** True only for the one bounded document-language repair call. Log-only, not persisted. */
  repair?: boolean;
  /**
   * A caller-supplied reason for a gate rejection, preferred over {@link QUALITY_REJECTED} when the
   * caller knows something sharper. Profile extraction passes its grade's `retryReason`
   * ('pains_insufficient', 'not_a_product', ...), which is the difference between knowing THAT a rung
   * was refused and knowing WHY.
   */
  gateReason?: string | null;
}

/**
 * Build one `ParseCallMetric` from a ladder `RungAttempt`.
 *
 * `error_name` resolution, in order: a real transport/parse error wins and includes its structured
 * finish reason when available (`AI_NoObjectGeneratedError:length`); a successfully returned text
 * walk with finish reason `length` gets `finish_reason:length` because its output is incomplete;
 * then a gate rejection gets `gateReason` when supplied, else the sentinel. Otherwise the rung
 * genuinely succeeded and the column is null. Text-walk throws expose no finish reason because
 * generateText has no output strategy; object-walk NoObjectGeneratedError failures do expose it.
 * Parsed-but-rejected rungs keep the gate reason unchanged because their model call succeeded.
 * `rung` and `attempt` are the same 1-based ladder position - the parse path has no separate
 * transient-retry index, exactly like the draft path. This intentionally reuses the free-text column
 * because `llm_call_metrics` has no `finish_reason` column.
 */
export function parseMetricFrom(attempt: RungAttempt, ctx: ParseMetricContext): ParseCallMetric {
  const generationError =
    attempt.errorName && attempt.finishReason
      ? `${attempt.errorName}:${attempt.finishReason}`
      : attempt.errorName;
  const truncatedText =
    attempt.errorName === null && attempt.finishReason === 'length' ? FINISH_REASON_LENGTH : null;
  const errorName =
    generationError ??
    truncatedText ??
    (attempt.gateRejected ? (ctx.gateReason ?? QUALITY_REJECTED) : null);

  return {
    workspace_id: ctx.workspaceId,
    platform: ctx.operation,
    model: attempt.modelId,
    rung: attempt.rung,
    input_tokens: attempt.inputTokens,
    output_tokens: attempt.outputTokens,
    reasoning_tokens: attempt.reasoningTokens,
    duration_ms: Math.round(attempt.durationMs),
    timeout_hit: attempt.timeoutHit,
    prompt_chars: attempt.promptChars,
    attempt: attempt.rung,
    corrections: 0,
    error_name: errorName,
    cache_hit: false,
  };
}

/**
 * Record one parse-path rung: a `[parse] {"stage":"rung",...}` line through the shared structured
 * logger plus a FIRE-AND-FORGET insert into `llm_call_metrics`. Never awaited and never thrown from,
 * so a missing table, absent service-role credentials, or a failing insert can never break a parse -
 * the writer already guarantees that and this function adds no path around it.
 */
export function recordParseCallMetric(
  metric: ParseCallMetric,
  context: Pick<ParseMetricContext, 'repair'> = {},
): void {
  logEvent('parse', 'rung', {
    ...metric,
    ...(context.repair === undefined ? {} : { repair: context.repair }),
  });
  void insertLlmCallMetricRow(metric as unknown as Record<string, unknown>, '[parse]');
}

/**
 * Build and record one rung - the shape every instrumented call site wants.
 *
 * Writes NOTHING without a workspace. See {@link ParseMetricContext.workspaceId}: the alternative
 * silently turns every bench run into production telemetry and produces rows nobody can attribute.
 */
export function recordParseRung(attempt: RungAttempt, ctx: ParseMetricContext): void {
  if (!ctx.workspaceId) return;
  recordParseCallMetric(parseMetricFrom(attempt, ctx), { repair: ctx.repair });
}
