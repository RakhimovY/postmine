


import 'server-only';
import { SCRAPE_TIMEOUT_MS, type Scraper, type ScrapeResult } from './scraper';
import type { SpendAttribution } from '@/lib/spend/features';
import { spendRequest } from '@/lib/spend/request';

const TAVILY_EXTRACT_URL = 'https://api.tavily.com/extract';

interface TavilyExtractResponse {
  results?: Array<{ url?: string; raw_content?: string }>;
}

export const tavilyScraper: Scraper = {
  name: 'tavily',
  async scrape(url: string, attribution: SpendAttribution): Promise<ScrapeResult> {
    const apiKey = process.env.TAVILY_API_KEY;
    if (!apiKey) {
      return { ok: false, content: '', error: 'TAVILY_API_KEY is not set', failureReason: 'provider_error' };
    }

    let res: Response;
    try {
      res = await spendRequest({ provider: 'tavily', operation: 'extract', attribution, unitKind: 'request' }, () => fetch(TAVILY_EXTRACT_URL, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify({ urls: [url], extract_depth: 'advanced', format: 'markdown' }),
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
        error: `tavily extract failed (${res.status})`,
        failureReason: res.status === 404 ? 'not_found' : 'http_error',
      };
    }

    let body: TavilyExtractResponse;
    try {
      body = (await res.json()) as TavilyExtractResponse;
    } catch (err) {
      return {
        ok: false,
        content: '',
        error: err instanceof Error ? err.message : String(err),
        failureReason: 'provider_error',
      };
    }

    const content = body.results?.[0]?.raw_content ?? '';
    if (!content) {
      return { ok: false, content: '', error: 'tavily returned no content', failureReason: 'technical_empty' };
    }

    return { ok: true, content };
  },
};
