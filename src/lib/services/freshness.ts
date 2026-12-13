


import 'server-only';
import { safeFetch } from './ssrf';
import type { FreshnessGate } from './scraper';

/** Minimum length (normalized chars) for a live marker to be trustworthy - avoids matching on a
 *  trivial/generic fragment that would appear in almost any page. */
const MIN_MARKER_LEN = 12;

/** Cap on the direct live-HTML fetch: this is a best-effort backstop, never a blocker. */
const LIVE_FETCH_TIMEOUT_MS = 8_000;

/** Common brand/section separators inside a <title> (e.g. "Headline | Brand"). */
const TITLE_SEPARATORS = /\s[|–—·:\-]\s/;

export interface FreshnessResult {
  /** false = the live page's markers are all ABSENT from the scrape (stale-suspect). */
  fresh: boolean;
  /** true when we had at least one usable live marker to judge against. */
  checked: boolean;
  /** the normalized live markers we compared (title / h1 / longest title segment). */
  markers: string[];
}

/** Lowercase, replace every non-alphanumeric run with a single space, trim. */
function normalizeText(s: string): string {
  return s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Strip HTML tags and decode the handful of entities that show up in titles/headings. */
function stripTags(html: string): string {
  return html
    .replace(/<[^>]*>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#0?39;|&apos;/gi, "'");
}

function firstMatch(re: RegExp, html: string): string | null {
  const m = re.exec(html);
  return m ? m[1] : null;
}

/**
 * Pull coarse identity markers out of live HTML: the first <h1> and the <title>. From the title
 * we also derive its longest separator-delimited segment (so "Headline | Brand" yields "headline"
 * as well, which survives even when the scrape drops the brand suffix). Markers are normalized,
 * length-filtered (>= MIN_MARKER_LEN), and deduped. Empty array = nothing reliable to judge on.
 */
export function extractLiveMarkers(html: string): string[] {
  const raw: string[] = [];

  const h1 = firstMatch(/<h1[^>]*>([\s\S]*?)<\/h1>/i, html);
  if (h1) raw.push(stripTags(h1));

  const title = firstMatch(/<title[^>]*>([\s\S]*?)<\/title>/i, html);
  if (title) {
    const stripped = stripTags(title);
    raw.push(stripped);
    // The longest segment after splitting on brand/section separators.
    const segments = stripped.split(TITLE_SEPARATORS).sort((a, b) => b.length - a.length);
    if (segments.length > 1 && segments[0]) raw.push(segments[0]);
  }

  const markers = new Set<string>();
  for (const r of raw) {
    const n = normalizeText(r);
    if (n.length >= MIN_MARKER_LEN) markers.add(n);
  }
  return [...markers];
}

/**
 * The shared marker-compare core (single source of truth for both assessFreshness and the gate):
 * a scrape is fresh when we have NO usable markers to judge on (never flag on a guess) OR at least
 * one live marker appears verbatim in the normalized scrape. Stale-suspect = we had markers and
 * NONE of them matched (the radical-divergence case).
 */
function matchesAnyMarker(scrapedContent: string, markers: string[]): boolean {
  if (markers.length === 0) return true;
  const hay = normalizeText(scrapedContent);
  return markers.some((m) => hay.includes(m));
}

/**
 * Compare scraped content against live HTML. fresh=false only when we HAD usable live markers and
 * NONE of them appear in the scrape (the radical-divergence / stale case). No markers -> checked
 * false, fresh true (we never flag on a guess).
 */
export function assessFreshness(scrapedContent: string, liveHtml: string): FreshnessResult {
  const markers = extractLiveMarkers(liveHtml);
  return {
    fresh: matchesAnyMarker(scrapedContent, markers),
    checked: markers.length > 0,
    markers,
  };
}

/**
 * Best-effort direct fetch of the live page HTML for the freshness compare. SSRF-guarded via
 * safeFetch, cache:'no-store' so we hit the live origin (not a runtime cache), short timeout.
 * Returns null on any failure or a non-HTML response - the caller then simply skips the check.
 */
export async function fetchLiveHtml(url: string): Promise<string | null> {
  try {
    const res = await safeFetch(url, {
      headers: {
        Accept: 'text/html,application/xhtml+xml',
        'User-Agent': 'Mozilla/5.0 (compatible; PostMineBot/1.0; +https://postmine.tech)',
      },
      cache: 'no-store',
      signal: AbortSignal.timeout(LIVE_FETCH_TIMEOUT_MS),
    });
    if (!res.ok) return null;
    const type = res.headers.get('content-type') ?? '';
    if (type && !type.includes('html')) return null;
    return await res.text();
  } catch {
    return null;
  }
}



export async function buildFreshnessGate(url: string): Promise<FreshnessGate | null> {
  const liveHtml = await fetchLiveHtml(url);
  if (liveHtml === null) return null;
  const markers = extractLiveMarkers(liveHtml);
  return {
    markers,
    isFresh: (scrapedContent: string) => matchesAnyMarker(scrapedContent, markers),
  };
}
