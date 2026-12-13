


export type SpendProvider = 'openai' | 'google' | 'twitterapi' | 'official' | 'typesafe' | 'resend' | 'exa' | 'serper' | 'tavily' | 'jina' | 'firecrawl' | 'soniox';

export type UnitKind =
  | 'input_token'
  | 'cached_input_token'
  | 'output_token'
  | 'credit'
  | 'post_read'
  | 'user_read'
  | 'request'
  | 'request_with_url'
  | 'email'
  | 'audio_second';

export interface PriceRef {
  url: string;
  /** The day the source was read (YYYY-MM-DD). */
  readDate: string;
}

export interface PriceEntry {
  provider: SpendProvider;
  operation: string;
  unit: UnitKind;
  usd: number;
  effectiveFrom: string;
  ref: PriceRef;
}

/** Read date of the official X page (re-read for this change) and of the values carried into this table. */
const READ_DATE = '2026-10-13';
/** Base entries apply from the start of time; a later entry supersedes them. */
const BASE_FROM = '1970-01-01T00:00:00.000Z';
const GEMINI_DOUBLED_FROM = '2027-01-01T00:00:00.000Z';

const OPENAI_REF: PriceRef = { url: 'https://developers.openai.com/api/docs/models/gpt-6-luna', readDate: READ_DATE };
const OPENAI_PRICING_REF: PriceRef = { url: 'https://developers.openai.com/api/docs/pricing', readDate: READ_DATE };
const GOOGLE_REF: PriceRef = { url: 'https://ai.google.dev/gemini-api/docs/pricing', readDate: READ_DATE };
const TWITTERAPI_REF: PriceRef = { url: 'https://twitterapi.io/pricing', readDate: READ_DATE };
const X_REF: PriceRef = { url: 'https://docs.x.com/x-api/getting-started/pricing', readDate: READ_DATE };

const X_READ_REF: PriceRef = { url: X_REF.url, readDate: '2026-12-13' };

/** TwitterAPI.io operations metered in credits (every X op of that provider). */
const TWITTERAPI_OPERATIONS = [
  'advanced_search', 'tweet_replies', 'tweets_by_ids', 'users_by_ids', 'user_info', 'user_search',
  'user_tweet_timeline', 'user_followers', 'user_followers_preview', 'user_followings', 'list_members', 'user_mentions',
] as const;

function llmEntries(
  provider: 'openai' | 'google',
  operation: string,
  ref: PriceRef,
  rates: { input: number; cached: number; output: number },
  doubledFrom?: string,
): PriceEntry[] {
  const units: Array<[UnitKind, number]> = [
    ['input_token', rates.input],
    ['cached_input_token', rates.cached],
    ['output_token', rates.output],
  ];
  const base = units.map(([unit, usd]) => ({ provider, operation, unit, usd, effectiveFrom: BASE_FROM, ref }));
  if (!doubledFrom) return base;
  return [...base, ...units.map(([unit, usd]) => ({ provider, operation, unit, usd: usd * 2, effectiveFrom: doubledFrom, ref }))];
}

export const PRICE_TABLE: readonly PriceEntry[] = [
  // gpt-6-luna standard rates; the 2x long-context tier starts above 272K input tokens, beyond every
  // caller's input ceiling. Gemini 3.8 Flash doubles from 2027-01-01 UTC.
  ...llmEntries('openai', 'gpt-6-luna', OPENAI_REF, { input: 0.1, cached: 0.01, output: 0.5 }),
  // Embeddings list price (OpenAI pricing table, Embedding rows, read 2026-10-13). Gemini gemini-embedding-001 has
  // no list price on the Gemini pricing page read the same day, so it has no entry and its calls are unpriced.
  { provider: 'openai', operation: 'text-embedding-3-small', unit: 'input_token', usd: 0.02, effectiveFrom: BASE_FROM, ref: OPENAI_PRICING_REF },
  ...llmEntries('google', 'gemini-3.8-flash', GOOGLE_REF, { input: 0.75, cached: 0.075, output: 3.75 }, GEMINI_DOUBLED_FROM),
  ...TWITTERAPI_OPERATIONS.map((operation): PriceEntry => ({
    provider: 'twitterapi', operation, unit: 'credit', usd: 0.00001, effectiveFrom: BASE_FROM, ref: TWITTERAPI_REF,
  })),
  // Official X pay-per-usage prices. Not priced on that page, so no entry (unpriced): oauth_token,
  // oauth_revoke, media_upload, tweet_delete.
  // Conservative standard resource rates, without owned-read discounts or deduplication.
  { provider: 'official', operation: 'user_info', unit: 'user_read', usd: 0.010, effectiveFrom: BASE_FROM, ref: X_READ_REF },
  { provider: 'official', operation: 'user_tweet_timeline', unit: 'post_read', usd: 0.005, effectiveFrom: BASE_FROM, ref: X_READ_REF },
  { provider: 'official', operation: 'user_tweet_timeline', unit: 'user_read', usd: 0.010, effectiveFrom: BASE_FROM, ref: X_READ_REF },
  { provider: 'official', operation: 'users_me', unit: 'user_read', usd: 0.01, effectiveFrom: BASE_FROM, ref: X_REF },
  { provider: 'official', operation: 'tweet_create', unit: 'request', usd: 0.015, effectiveFrom: BASE_FROM, ref: X_REF },
  { provider: 'official', operation: 'tweet_create', unit: 'request_with_url', usd: 0.2, effectiveFrom: BASE_FROM, ref: X_REF },
  { provider: 'official', operation: 'media_metadata', unit: 'request', usd: 0.005, effectiveFrom: BASE_FROM, ref: X_REF },
   
  // token-priced (about 5k tokens per page at its published per-token rate); Firecrawl scrape = 1 credit at the
  // Hobby plan price ($19 / 5,000 credits). Re-read the pricing pages before any billing use.
  { provider: 'jina', operation: 'reader', unit: 'request', usd: 0.0001, effectiveFrom: BASE_FROM, ref: { url: 'https://jina.ai/reader/', readDate: '2026-11-03' } },
  { provider: 'firecrawl', operation: 'scrape', unit: 'request', usd: 0.0038, effectiveFrom: BASE_FROM, ref: { url: 'https://www.firecrawl.dev/pricing', readDate: '2026-11-03' } },
];

/** The entry for provider + operation + unit that applies at `at`, or null when unpriced. */
export function lookupPrice(provider: SpendProvider, operation: string, unit: UnitKind, at: Date): PriceEntry | null {
  const instant = at.getTime();
  let best: PriceEntry | null = null;
  for (const entry of PRICE_TABLE) {
    if (entry.provider !== provider || entry.operation !== operation || entry.unit !== unit) continue;
    const from = Date.parse(entry.effectiveFrom);
    if (from > instant) continue;
    if (best === null || from > Date.parse(best.effectiveFrom)) best = entry;
  }
  return best;
}

/** Stored `price_ref` text: the source URL and the day it was read. */
export function priceRefText(entry: PriceEntry): string {
  return `${entry.ref.url} (read ${entry.ref.readDate})`;
}

export interface LlmTokens {
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
}

/**
 * USD cost of one LLM call at `at`, or null when the model has no price there. Input is billed net of
 * the cached part, the cached part at the cached rate, and output (incl. reasoning when billed) at the
 * output rate. Rates are per 1M tokens.
 */
export function priceLlmCall(modelId: string, tokens: LlmTokens, at: Date): { costUsd: number; priceRef: string } | null {
  const priced = PRICE_TABLE.find((entry) => entry.operation === modelId && entry.unit === 'input_token');
  if (!priced) return null;
  const provider = priced.provider;
  const input = lookupPrice(provider, modelId, 'input_token', at);
  const cached = lookupPrice(provider, modelId, 'cached_input_token', at);
  const output = lookupPrice(provider, modelId, 'output_token', at);
  if (!input || !cached || !output) return null;
  const costUsd = ((tokens.inputTokens - tokens.cachedInputTokens) * input.usd
    + tokens.cachedInputTokens * cached.usd
    + tokens.outputTokens * output.usd) / 1_000_000;
  return { costUsd, priceRef: priceRefText(input) };
}

/** The USD value of one TwitterAPI.io credit at `at` (the table's only credit price). */
export function twitterApiCreditUsd(at: Date = new Date()): number {
  const entry = lookupPrice('twitterapi', 'advanced_search', 'credit', at);
  if (!entry) throw new Error('twitterapi credit price missing from PRICE_TABLE');
  return entry.usd;
}

/** The input and output rates (USD per 1M tokens) an LLM model has at `at`, or null when unpriced. */
export function llmRatesAt(modelId: string, at: Date): { input: number; output: number } | null {
  const priced = PRICE_TABLE.find((entry) => entry.operation === modelId && entry.unit === 'input_token');
  if (!priced) return null;
  const input = lookupPrice(priced.provider, modelId, 'input_token', at);
  const output = lookupPrice(priced.provider, modelId, 'output_token', at);
  return input && output ? { input: input.usd, output: output.usd } : null;
}

/** price_ref of a call whose merchant rate is not known yet: the row keeps its units and stays unpriced, never 0. */
export const UNPRICED_MERCHANT_RATE = 'unpriced: merchant rate unknown';

/**
 * USD cost of one embeddings request (input tokens only, per 1M tokens). Null when the model has no list price (no
 * price_ref either: r3 keeps gemini-embedding-001 unpriced rather than borrowing a rate) or the provider reported no
 * token count: nothing is estimated.
 */
export function priceEmbeddingCall(provider: SpendProvider, model: string, inputTokens: number | null, at: Date): { costUsd: number | null; priceRef: string | null } {
  const entry = lookupPrice(provider, model, 'input_token', at);
  if (!entry) return { costUsd: null, priceRef: null };
  if (inputTokens === null) return { costUsd: null, priceRef: `unpriced: no token count reported (${priceRefText(entry)})` };
  return { costUsd: inputTokens * entry.usd / 1_000_000, priceRef: priceRefText(entry) };
}
