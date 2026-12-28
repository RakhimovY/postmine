


import 'server-only';
import { SCRAPE_TIMEOUT_MS, type Scraper, type ScrapeResult } from './scraper';
import type { SpendAttribution } from '@/lib/spend/features';
import { spendRequest } from '@/lib/spend/request';

const FIRECRAWL_SCRAPE_URL = 'https://api.firecrawl.dev/v2/scrape';

interface FirecrawlScrapeResponse {
  success?: boolean;
  data?: {
    markdown?: string;
    links?: string[];
    /** A repeated meta tag arrives as an array. */
    metadata?: { title?: string | string[]; description?: string | string[] };
  };
}

const metaText = (value: string | string[] | undefined): string => [value].flat()[0]?.trim() ?? '';

/** `mainPage` reads the whole page with its links (Firecrawl takes links from the filtered HTML, so header and footer need the filter off). */
async function scrapeFirecrawl(url: string, attribution: SpendAttribution, mainPage: boolean): Promise<ScrapeResult> {
  const apiKey = process.env.FIRECRAWL_API_KEY;
  if (!apiKey) {
    return { ok: false, content: '', error: 'FIRECRAWL_API_KEY is not set', failureReason: 'provider_error' };
  }

  let res: Response;
  try {
    res = await spendRequest({ provider: 'firecrawl', operation: 'scrape', attribution, unitKind: 'request' }, () => fetch(FIRECRAWL_SCRAPE_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        url,
        formats: mainPage ? ['markdown', 'links'] : ['markdown'],
        proxy: 'auto',
        onlyMainContent: !mainPage,
         
        maxAge: 0,
      }),
      signal: AbortSignal.timeout(SCRAPE_TIMEOUT_MS),
    }));
  } catch (err) {
    return {
      ok: false,
      content: '',
      error: err instanceof Error ? err.message : String(err),
      failureReason: 'transport',
    };
  }

  if (!res.ok) {
    return {
      ok: false,
      content: '',
      error: `firecrawl scrape failed (${res.status})`,
      failureReason: res.status === 404 ? 'not_found' : 'http_error',
    };
  }

  let body: FirecrawlScrapeResponse;
  try {
    body = (await res.json()) as FirecrawlScrapeResponse;
  } catch (err) {
    return {
      ok: false,
      content: '',
      error: err instanceof Error ? err.message : String(err),
      failureReason: 'provider_error',
    };
  }

  if (!body.success) {
    return { ok: false, content: '', error: 'firecrawl returned success:false', failureReason: 'provider_error' };
  }

  const content = body.data?.markdown ?? '';
  if (!content) {
    return { ok: false, content: '', error: 'firecrawl returned no content', failureReason: 'technical_empty' };
  }

  return {
    ok: true,
    content,
    links: body.data?.links,
    title: metaText(body.data?.metadata?.title),
    description: metaText(body.data?.metadata?.description),
  };
}

export const firecrawlScraper: Scraper = {
  name: 'firecrawl',
  scrape: (url, attribution) => scrapeFirecrawl(url, attribution, false),
};

export const firecrawlMainPageScraper: Scraper = {
  name: 'firecrawl',
  scrape: (url, attribution) => scrapeFirecrawl(url, attribution, true),
};
