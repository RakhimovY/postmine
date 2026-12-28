/**
 * The canonical project-parse fetch stage, shared by the product route and the real-site harness.
 * The harness must call this function rather than copying provider order, freshness escalation,
 * short-candidate recovery, subpage enrichment, or the LLM input cap.
 */

import 'server-only';

import { logEvent, logWarn } from '@/lib/log';
import {
  MAX_LANDING_CANDIDATES,
  MAX_SUBPAGES,
  PARSE_PROVIDER_COUNT,
  SHORT_CANDIDATE_RECOVERY_CHARS,
} from './parse-cost-bounds';
import { buildFreshnessGate as realBuildFreshnessGate } from '@/lib/services/freshness';
import { firecrawlScraper } from '@/lib/services/firecrawl';
import {
  ScrapeFailed,
  readFailure,
  scrapeWithChain,
  type FreshnessGate,
  type Scraper,
  type ScrapeResult,
} from '@/lib/services/scraper';
import { tavilyScraper } from '@/lib/services/tavily';
import type { SpendAttribution } from '@/lib/spend/features';

/** Cap the concatenated scrape handed to the LLM (token + latency budget). */
export const MAX_PROJECT_PARSE_INPUT_CHARS = 30_000;

export interface ProjectScrapeResult {
  content: string;
  /** Exact pages whose content is present in `content`; used to validate model-attributed citations. */
  sourceUrls: string[];
  /** Landing provider order actually retained, including short-candidate recovery. */
  landingProviders: string[];
  /** Providers that supplied best-effort enrichment subpages. */
  subpageProviders: string[];
}

interface ProjectScrapeDeps {
  scrapers: Scraper[];
  buildFreshnessGate: (url: string) => Promise<FreshnessGate | null>;
  /** The already-read landing page; without it the chain reads `url`. */
  landing?: ScrapeResult;
}

const PARSE_SCRAPERS = [firecrawlScraper, tavilyScraper];
if (PARSE_SCRAPERS.length !== PARSE_PROVIDER_COUNT) {
  throw new Error('parse provider count drifted from the documented cost bound');
}

const DEFAULT_DEPS: ProjectScrapeDeps = {
  scrapers: PARSE_SCRAPERS,
  buildFreshnessGate: realBuildFreshnessGate,
};

const SUBPAGE_RE = /\/(pricing|about|features?|product)\b/i;

function findSubpageUrls(baseUrl: string, content: string): string[] {
  const found = new Map<string, true>();
  const linkRe = /\]\(([^)\s]+)\)/g;
  let match: RegExpExecArray | null;
  while ((match = linkRe.exec(content)) !== null && found.size < MAX_SUBPAGES * 3) {
    const href = match[1];
    if (!SUBPAGE_RE.test(href)) continue;
    try {
      const absolute = new URL(href, baseUrl);
      if (absolute.hostname !== new URL(baseUrl).hostname) continue;
      const normalized = absolute.toString();
      if (normalized === baseUrl) continue;
      found.set(normalized, true);
    } catch {
      // Skip unparseable hrefs.
    }
  }
  return [...found.keys()].slice(0, MAX_SUBPAGES);
}

function combineLandingCandidates(candidates: Array<{ content: string }>): string {
  if (candidates.length === 1) return candidates[0].content;
  return candidates
    .map(
      (candidate, index) =>
        `=== SCRAPER CANDIDATE ${index + 1} ===\n${candidate.content}\n=== END SCRAPER CANDIDATE ${index + 1} ===`,
    )
    .join('\n\n');
}

export async function scrapeProjectSite(
  url: string,
  spend: SpendAttribution,
  deps: ProjectScrapeDeps = DEFAULT_DEPS,
): Promise<ProjectScrapeResult> {
   
  // Attach the rejection handler at creation so the overlapped promise can never become an
  // unhandled rejection before scrapeWithChain reaches that decision point.
  const freshnessGate = deps.buildFreshnessGate(url).catch(() => null);
  const landing = deps.landing ?? await scrapeWithChain(url, deps.scrapers, spend, freshnessGate);
  const landingCandidates = [landing];

  if (landing.content.length < SHORT_CANDIDATE_RECOVERY_CHARS) {
    const winnerIndex = deps.scrapers.findIndex((scraper) => scraper.name === landing.provider);
    const remaining = winnerIndex >= 0 ? deps.scrapers.slice(winnerIndex + 1) : [];
    if (remaining.length > 0 && landingCandidates.length < MAX_LANDING_CANDIDATES) {
      try {
        const second = await scrapeWithChain(url, remaining, spend, freshnessGate);
        landingCandidates.push(second);
        logEvent('parse', 'short_candidate_collected', {
          providers: landingCandidates.map((candidate) => candidate.provider ?? 'unknown'),
          candidate_count: landingCandidates.length,
        });
      } catch (error) {
        logWarn('parse', 'short_candidate_unavailable', {
          candidate_count: landingCandidates.length,
          ...(error instanceof ScrapeFailed
            ? {
                attempts: error.attempts.map(({ scraper, reason }) => ({ scraper, reason })),
              }
            : {}),
        });
      }
    }
  }

  const landingContent = combineLandingCandidates(landingCandidates);
  const parts = [`=== SOURCE PAGE ${url} ===\n${landingContent}`];
  const subpageUrls = findSubpageUrls(url, landingContent);
  const subpages = await Promise.all(
    subpageUrls.map(async (subUrl) => {
      try {
        return await scrapeWithChain(subUrl, deps.scrapers, spend);
      } catch (error) {
        // Best-effort: a failed subpage does not fail the parse.
        logWarn('parse', 'subpage_failed', { host: new URL(url).hostname, ...readFailure(error) });
        return null;
      }
    }),
  );
  const subpageProviders: string[] = [];
  const sourceUrls = [url];
  for (const [index, subpage] of subpages.entries()) {
    if (!subpage) continue;
    const sourceUrl = subpageUrls[index];
    parts.push(`=== SOURCE PAGE ${sourceUrl} ===\n${subpage.content}`);
    sourceUrls.push(sourceUrl);
    subpageProviders.push(subpage.provider ?? 'unknown');
  }

  return {
    content: parts.join('\n\n---\n\n').slice(0, MAX_PROJECT_PARSE_INPUT_CHARS),
    sourceUrls,
    landingProviders: landingCandidates.map((candidate) => candidate.provider ?? 'unknown'),
    subpageProviders,
  };
}
