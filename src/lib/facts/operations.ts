import 'server-only';

import { logEvent, logWarn } from '@/lib/log';

export const FACT_OPERATION_CODES = [
  'ok',
  'no_change',
  'fact_inventory_full',
  'fact_version_conflict',
  'higher_authority_conflict',
  'invalid_fact_write',
  'provider_unavailable',
  'stale_parse_generation',
  'storage_error',
  'timeout',
] as const;

export type FactOperationCode = (typeof FACT_OPERATION_CODES)[number];
export type FactOperationOutcome = 'completed' | 'partial' | 'failed' | 'degraded' | 'canceled';

export class FactOperationFailure extends Error {
  constructor(public readonly code: FactOperationCode) {
    super('fact_operation_failed');
    this.name = 'FactOperationFailure';
  }
}

type FactOperationContext = {
  operation: 'materialization' | 'answer_extraction' | 'reload' | 'turn_update' | 'write' | 'profile_write' | 'backfill';
  projectId: string;
  workspaceId: string;
  userId?: string | null;
  inputCount: number;
};

export type FactOperationSummary = {
  outcome?: Exclude<FactOperationOutcome, 'failed'>;
  code?: FactOperationCode;
  writtenCount?: number;
  unchangedCount?: number;
};

const allowedCode = (value: unknown): FactOperationCode => (
  typeof value === 'string' && (FACT_OPERATION_CODES as readonly string[]).includes(value)
    ? value as FactOperationCode
    : 'storage_error'
);

export const normalizeFactOperationCode = allowedCode;

export function factOperationCodeFromRpcError(error: unknown): FactOperationCode {
  const message = typeof (error as { message?: unknown } | null)?.message === 'string'
    ? (error as { message: string }).message
    : '';
  return FACT_OPERATION_CODES.find((code) => message.includes(code)) ?? 'storage_error';
}

export function factOperationSummaryFromRpcData(data: unknown): FactOperationSummary {
  const payload = typeof data === 'object' && data !== null
    ? data as { outcome?: unknown; code?: unknown; written_count?: unknown; unchanged_count?: unknown }
    : null;
  return {
    outcome: payload?.outcome === 'partial' || payload?.outcome === 'degraded' || payload?.outcome === 'canceled'
      ? payload.outcome
      : undefined,
    code: payload ? normalizeFactOperationCode(payload.code) : 'no_change',
    writtenCount: typeof payload?.written_count === 'number' ? payload.written_count : 0,
    unchangedCount: typeof payload?.unchanged_count === 'number' ? payload.unchanged_count : 0,
  };
}

export async function runFactOperation<T>(
  context: FactOperationContext,
  execute: () => Promise<T>,
  summarize: (value: T) => FactOperationSummary = () => ({}),
): Promise<T> {
  const operationId = crypto.randomUUID();
  const startedAt = performance.now();
  const base = {
    operationId,
    operation: context.operation,
    projectId: context.projectId,
    workspaceId: context.workspaceId,
    ...(context.userId ? { userId: context.userId } : {}),
    inputCount: context.inputCount,
  };
  try {
    const value = await execute();
    const summary = summarize(value);
    logEvent('facts', 'operation_terminal', {
      ...base,
      outcome: summary.outcome ?? 'completed',
      code: summary.code ?? 'ok',
      elapsedMs: Math.max(0, Math.round(performance.now() - startedAt)),
      writtenCount: summary.writtenCount ?? 0,
      unchangedCount: summary.unchangedCount ?? 0,
    });
    return value;
  } catch (error) {
    const failure = error instanceof FactOperationFailure
      ? error
      : new FactOperationFailure(allowedCode((error as { code?: unknown } | null)?.code));
    logWarn('facts', 'operation_terminal', {
      ...base,
      outcome: 'failed',
      code: failure.code,
      elapsedMs: Math.max(0, Math.round(performance.now() - startedAt)),
      writtenCount: 0,
      unchangedCount: 0,
    });
    throw failure;
  }
}
