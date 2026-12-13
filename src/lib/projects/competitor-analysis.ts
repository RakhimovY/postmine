


import 'server-only';
import { scrapeWithChain } from '@/lib/services/scraper';
import { tavilyScraper } from '@/lib/services/tavily';
import { jinaScraper } from '@/lib/services/jina';
import { firecrawlScraper } from '@/lib/services/firecrawl';
import { assertPublicUrl, type Competitor } from '@/lib/services/competitors';
import { stripWwwPrefix } from '@/lib/url';
import {
  foundationContext,
  generateDoc,
  competitorAnalysisPrompt,
  type CompetitorDossierInput,
} from './doc-engine';
import type { ProductProfile } from './project-body-schema';
import type { SpendAttribution } from '@/lib/spend/features';

const SCRAPERS = [tavilyScraper, jinaScraper, firecrawlScraper];
const MAX_LANDING_CHARS = 6_000;
const MAX_PRICING_CHARS = 4_000;

/** Scrape one URL, returning its content or '' (best-effort: never throws). */
export type CompetitorScrapeFn = (url: string) => Promise<string>;

async function scrapeOrEmpty(url: string, spend: SpendAttribution): Promise<string> {
  try {
    if (!assertPublicUrl(url)) return '';
    const result = await scrapeWithChain(url, SCRAPERS, spend);
    return result.content;
  } catch {
    return '';
  }
}



function competitorHost(url: string | null | undefined): string {
  if (!url) return '';
  try {
    return stripWwwPrefix(new URL(url).hostname);
  } catch {
    return '';
  }
}

/**
 * Scrape one rival into a dossier input: landing + a /pricing probe (origin + /pricing).
 * Both are best-effort - a failed scrape yields '' and the prompt falls back honestly
 * ("scrape failed" / "not published in scraped content"), never an invented claim.
 */
export async function scrapeCompetitorDossier(
  competitor: Competitor,
  scrape: CompetitorScrapeFn,
): Promise<CompetitorDossierInput> {
  const host = competitorHost(competitor.url) || (competitor.name ?? '');
  const landingMarkdown = (await scrape(competitor.url)).slice(0, MAX_LANDING_CHARS);

  let pricingMarkdown = '';
  try {
    const pricingUrl = new URL(competitor.url).origin + '/pricing';
    pricingMarkdown = (await scrape(pricingUrl)).slice(0, MAX_PRICING_CHARS);
  } catch {
    // Unparseable competitor url - skip the pricing probe.
  }

  return {
    name: competitor.name || host,
    host,
    relationship: competitor.relationship ?? null,
    evidence: competitor.relationship ? (competitor.evidence ?? competitor.reason) : undefined,
    landingMarkdown,
    pricingMarkdown,
  };
}

/**
 * Generate the competitor_analysis markdown for a set of discovered rivals. Scrapes
 * all rivals concurrently (best-effort), then runs the single doc prompt through the
 * shared model ladder + dash gate (generateDoc).
 */
export async function generateCompetitorAnalysis(args: {
  profile: ProductProfile;
  foundationMd: string;
  competitors: Competitor[];
  /** The owning workspace: every model attempt of the dossier, repairs included, is attributed to it. */
  workspaceId: string;
  scrape?: CompetitorScrapeFn;
}): Promise<string> {
  const { profile, foundationMd, competitors, workspaceId, scrape } = args;
  const spend: SpendAttribution = { feature: 'competitors', userId: null, workspaceId };
  const scrapeRival: CompetitorScrapeFn = scrape ?? ((url) => scrapeOrEmpty(url, spend));

  const dossiers = await Promise.all(
    competitors.map((competitor) => scrapeCompetitorDossier(competitor, scrapeRival)),
  );

  const ctx = foundationContext(profile, foundationMd);
  return generateDoc({ ...competitorAnalysisPrompt({ ctx, competitors: dossiers }), spendWorkspaceId: workspaceId });
}
