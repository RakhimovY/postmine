import 'server-only';

import { POST_AUDIT_RUN_DEFAULTS } from './defaults';




export const POST_AUDIT_DAILY_MAX_RUNS_ENV = 'POST_AUDIT_DAILY_MAX_RUNS';
export const POST_AUDIT_MONTHLY_MAX_USD_MICROS_ENV = 'POST_AUDIT_MONTHLY_MAX_USD_MICROS';
export const POST_AUDIT_LIVE_PRICE_CREDIT_MICROS_ENV = 'POST_AUDIT_LIVE_PRICE_CREDIT_MICROS';
export const POST_AUDIT_LIVE_PRICE_INPUT_TOKEN_NANOS_ENV = 'POST_AUDIT_LIVE_PRICE_INPUT_TOKEN_NANOS';

/** The window limits and unit prices handed to the SQL admission function as arguments. */
export interface LiveCapConfig {
  /** Live runs admitted per UTC day. */
  dailyMaxRuns: number;
  /** Worst-case live spend admitted per UTC calendar month, in micro-USD. */
  monthlyMaxUsdMicros: number;
  /** Worst-case price of ONE reader credit, in micro-USD. */
  priceCreditMicros: number;
  /** Worst-case price of ONE evaluator input token, in nano-USD. */
  priceInputTokenNanos: number;
}

/**
 * The worst-case budget one live run commits at admission, written once onto its row.
 *
 * `readerCreditCap` is the reader's full documented ceiling for a run: the reader phase
 * executes at most once per run (a re-driven collecting run with a standing reservation
 * is finalized `reader_uncertain` instead of re-read), so it is a true ceiling.
 * `evaluatorInputTokenCap` is the run-level gate the runner checks before every post
 * reservation; a provider that reports more actual input tokens than the per-post
 * reservation can push a run past it, which is exactly why the aggregate sums
 * GREATEST(admission, spent + reserved) and lets a real overrun outvote the envelope.
 */
export const LIVE_ADMISSION_RESERVATION = {
  credits: POST_AUDIT_RUN_DEFAULTS.readerCreditCap,
  inputTokens: POST_AUDIT_RUN_DEFAULTS.evaluatorInputTokenCap,
} as const;

/**
 * A plain non-negative integer, or null. Rejects missing values, negatives, decimals,
 * exponent notation, whitespace-only values, and anything beyond exact integer range - all
 * of which are operator mistakes that must not be guessed at.
 */
export function parseCapLimit(raw: string | undefined): number | null {
  if (raw === undefined || raw === null) return null;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const value = Number(trimmed);
  return Number.isSafeInteger(value) ? value : null;
}

/** A plain positive integer, or null. */
export function parseCapPrice(raw: string | undefined): number | null {
  const value = parseCapLimit(raw);
  return value !== null && value > 0 ? value : null;
}

/** null = the configuration is unusable; the caller MUST deny the create. */
export function readLiveCapConfig(
  env: Record<string, string | undefined> = process.env,
): LiveCapConfig | null {
  const dailyMaxRuns = parseCapLimit(env[POST_AUDIT_DAILY_MAX_RUNS_ENV]);
  const monthlyMaxUsdMicros = parseCapLimit(env[POST_AUDIT_MONTHLY_MAX_USD_MICROS_ENV]);
  const priceCreditMicros = parseCapPrice(env[POST_AUDIT_LIVE_PRICE_CREDIT_MICROS_ENV]);
  const priceInputTokenNanos = parseCapPrice(env[POST_AUDIT_LIVE_PRICE_INPUT_TOKEN_NANOS_ENV]);
  if (
    dailyMaxRuns === null
    || monthlyMaxUsdMicros === null
    || priceCreditMicros === null
    || priceInputTokenNanos === null
  ) {
    return null;
  }
  return { dailyMaxRuns, monthlyMaxUsdMicros, priceCreditMicros, priceInputTokenNanos };
}
