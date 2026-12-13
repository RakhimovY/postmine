


import 'server-only';
import { SCRAPE_TIMEOUT_MS, type Scraper, type ScrapeResult } from './scraper';
import type { SpendAttribution } from '@/lib/spend/features';
import { spendRequest } from '@/lib/spend/request';

const FIRECRAWL_SCRAPE_URL = 'https://api.firecrawl.dev/v2/scrape';

interface FirecrawlScrapeResponse {
  success?: boolean;
  data?: { markdown?: string };
}

export const firecrawlScraper: Scraper = {
  name: 'firecrawl',
  async scrape(url: string, attribution: SpendAttribution): Promise<ScrapeResult> {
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
          formats: ['markdown'],
          proxy: 'auto',
          onlyMainContent: true,
           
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

    return { ok: true, content };
  },
};
