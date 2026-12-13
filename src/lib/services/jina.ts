


import 'server-only';
import { SCRAPE_TIMEOUT_MS, type Scraper, type ScrapeResult } from './scraper';
import type { SpendAttribution } from '@/lib/spend/features';
import { spendRequest } from '@/lib/spend/request';

const JINA_READER_URL = 'https://r.jina.ai/';

interface JinaReaderResponse {
  data?: { content?: string; title?: string; url?: string };
}

export const jinaScraper: Scraper = {
  name: 'jina',
  async scrape(url: string, attribution: SpendAttribution): Promise<ScrapeResult> {
    const apiKey = process.env.JINA_API_KEY;
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      'X-Return-Format': 'markdown',
       
      'X-No-Cache': 'true',
    };
    if (apiKey) {
      headers.Authorization = `Bearer ${apiKey}`;
    }

    let res: Response;
    try {
      res = await spendRequest({ provider: 'jina', operation: 'reader', attribution, unitKind: 'request' }, () => fetch(JINA_READER_URL, {
        method: 'POST',
        headers,
        body: JSON.stringify({ url }),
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
        error: `jina reader failed (${res.status})`,
        failureReason: res.status === 404 ? 'not_found' : 'http_error',
      };
    }

    let body: JinaReaderResponse;
    try {
      body = (await res.json()) as JinaReaderResponse;
    } catch (err) {
      return {
        ok: false,
        content: '',
        error: err instanceof Error ? err.message : String(err),
        failureReason: 'provider_error',
      };
    }

    const content = body.data?.content ?? '';
    if (!content) {
      return { ok: false, content: '', error: 'jina returned no content', failureReason: 'technical_empty' };
    }

    return { ok: true, content };
  },
};
