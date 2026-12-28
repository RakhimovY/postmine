


import 'server-only';
import { logWarn } from '@/lib/log';
import type { SpendAttribution } from '@/lib/spend/features';

/** The result every Scraper returns. `ok` is the provider-level call outcome. */
export interface ScrapeResult {
  ok: boolean;
  content: string;
  error?: string;
  /** Safe category for an ok:false result. Raw provider detail remains internal in `error`. */
  failureReason?: Exclude<ScrapeAttemptReason, 'stale_suspect'>;
  

  provider?: string;
  

  staleFallback?: boolean;

  /** Set by a main-page read: the page links and its metadata. */
  links?: string[];
  title?: string;
  description?: string;
}

/** A single scrape provider. Providers OWN their HTTP + key handling. */
export interface Scraper {
  name: string;
  scrape(url: string, attribution: SpendAttribution): Promise<ScrapeResult>;
}

export type ScrapeAttemptReason =
  | 'transport'
  | 'http_error'
  | 'not_found'
  | 'provider_error'
  | 'access_wall'
  | 'technical_empty'
  | 'stale_suspect';

export interface ScrapeAttempt {
  scraper: string;
  reason: ScrapeAttemptReason;
  error: string;
}



export interface FreshnessGate {
  /** The normalized live markers this gate judges against (empty = nothing reliable to judge on). */
  markers: string[];
  /** true = the scraped content looks fresh (or we couldn't judge); false = stale-suspect. Pure. */
  isFresh(scrapedContent: string): boolean;
}

export type FreshnessGateInput = FreshnessGate | Promise<FreshnessGate | null>;

/** Technical floor below which the provider returned no usable document payload. */
export const MIN_CONTENT_LENGTH = 20;



export const SCRAPE_TIMEOUT_MS = 15_000;

/** Window (chars) we scan for bot-wall / block markers. */
const BLOCK_MARKER_WINDOW = 4000;



const SHORT_CONTENT_THRESHOLD = 1500;

/**
 * Interstitial-SHAPED phrases: specific multi-word markers of a bot-wall / challenge page. Distinct
 * enough that they don't appear in legitimate marketing copy, so they reject at ANY length.
 */
const INTERSTITIAL_RE =
  /just a moment|checking your browser|please enable javascript|enable javascript to continue|are you (a )?(robot|human)|verify you are (a )?human|attention required!|ddos protection by|access to this page has been denied|ray id:/i;

/**
 * Ambiguous single words that a real page uses in prose. They only indicate a wall on a SHORT
 * body (where there is no real content to dilute them), never on a long legitimate page.
 */
const BLOCK_WORD_RE = /captcha|cloudflare|access denied|403 forbidden|blocked|forbidden/i;



export function contentRejectionReason(
  content: string,
): Extract<ScrapeAttemptReason, 'technical_empty' | 'access_wall'> | null {
  if (!content || content.length < MIN_CONTENT_LENGTH) {
    return 'technical_empty';
  }
  const head = content.slice(0, BLOCK_MARKER_WINDOW);
  // A shaped interstitial phrase is a bot-wall regardless of length.
  if (INTERSTITIAL_RE.test(head)) {
    return 'access_wall';
  }
  // An ambiguous single word only signals a wall on a short body (a long legit page mentions it).
  if (content.length < SHORT_CONTENT_THRESHOLD && BLOCK_WORD_RE.test(head)) {
    return 'access_wall';
  }
  return null;
}



function providerFailureReason(result: ScrapeResult): ScrapeAttemptReason {
  if (result.failureReason) return result.failureReason;
  const detail = result.error ?? '';
  if (/\b404\b/.test(detail)) return 'not_found';
  if (/\b(?:4\d\d|5\d\d)\b/.test(detail)) return 'http_error';
  if (/ENOTFOUND|EAI_AGAIN|getaddrinfo|DNS|timed?\s*out|abort/i.test(detail)) return 'transport';
  return 'provider_error';
}

/**
 * Thrown when every scraper in the chain fails (call error OR invalid content).
 * Carries the per-scraper reason list so the caller can log exactly what happened.
 */
export class ScrapeFailed extends Error {
  constructor(public readonly attempts: ScrapeAttempt[]) {
    super(`Scrape failed: ${attempts.map(({ scraper, reason }) => `${scraper}=${reason}`).join(',')}`);
    this.name = 'ScrapeFailed';
  }
}



/** Provider and HTTP status or reason of a failed page read; never the message, which can name the page. */
export function readFailure(error: unknown): Record<string, unknown> {
  if (!(error instanceof ScrapeFailed)) return { error: error instanceof Error ? error.name : 'unknown' };
  const [{ scraper, reason, error: detail }] = error.attempts;
  return { error: error.name, provider: scraper, reason, status: /\((\d{3})\)/.exec(detail)?.[1] };
}

export async function scrapeWithChain(
  url: string,
  scrapers: Scraper[],
  attribution: SpendAttribution,
  freshnessGate?: FreshnessGateInput,
): Promise<ScrapeResult> {
  const attempts: ScrapeAttempt[] = [];
  const freshnessGatePromise = freshnessGate ? Promise.resolve(freshnessGate) : null;
  // The last valid-but-stale result, kept as the fallback for the all-providers-stale case.
  let lastStale: ScrapeResult | null = null;

  for (const scraper of scrapers) {
    let result: ScrapeResult;
    try {
      result = await scraper.scrape(url, attribution);
    } catch (err) {
      attempts.push({
        scraper: scraper.name,
        reason: 'transport',
        error: err instanceof Error ? err.message : String(err),
      });
      continue;
    }

    if (!result.ok) {
      attempts.push({
        scraper: scraper.name,
        reason: providerFailureReason(result),
        error: result.error ?? 'scrape failed',
      });
      continue;
    }

    const rejectionReason = contentRejectionReason(result.content);
    if (rejectionReason) {
      attempts.push({
        scraper: scraper.name,
        reason: rejectionReason,
        error:
          rejectionReason === 'access_wall'
            ? 'content rejected as access wall'
            : 'content below technical floor',
      });
      continue;
    }

     
    const stamped: ScrapeResult = { ...result, provider: scraper.name };

     
     
    // returned technically valid content. This overlaps the independent live-HTML and provider
    // fetches without weakening stale escalation.
    const resolvedFreshnessGate = freshnessGatePromise
      ? await freshnessGatePromise
      : null;
    if (resolvedFreshnessGate && !resolvedFreshnessGate.isFresh(result.content)) {
      lastStale = stamped;
      attempts.push({
        scraper: scraper.name,
        reason: 'stale_suspect',
        error: 'stale-suspect (freshness gate)',
      });
      logWarn('parse', 'stale_scrape_suspected', {
        provider: scraper.name,
        reason: 'stale_suspect',
      });
      continue;
    }

    return stamped;
  }

   
  // to the LAST one with a loud log (better a possibly-stale parse than none). Else all truly failed.
  if (lastStale) {
    logWarn('parse', 'stale_scrape_fallback', {
      provider: lastStale.provider ?? 'unknown',
      reason: 'all_providers_stale',
    });
    return { ...lastStale, staleFallback: true };
  }

  throw new ScrapeFailed(attempts);
}
