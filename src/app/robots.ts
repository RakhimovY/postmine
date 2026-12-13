


import type { MetadataRoute } from 'next';
import { BASE } from '@/lib/seo-alternates';

const SEARCH_CRAWLERS = ['OAI-SearchBot', 'Claude-SearchBot', 'PerplexityBot'];
const USER_FETCHERS = ['ChatGPT-User', 'Claude-User', 'Perplexity-User'];
const TRAINING_CRAWLERS = ['GPTBot', 'ClaudeBot', 'anthropic-ai', 'Applebot-Extended', 'Google-Extended'];

const DISALLOW = ['/api/'];

export default function robots(): MetadataRoute.Robots {
  return {
    rules: [
      {
        userAgent: '*',
        allow: '/',
        disallow: DISALLOW,
      },
      ...[...SEARCH_CRAWLERS, ...USER_FETCHERS, ...TRAINING_CRAWLERS].map((userAgent) => ({
        userAgent,
        allow: '/',
        disallow: DISALLOW,
      })),
    ],
    sitemap: `${BASE}/sitemap.xml`,
  };
}
