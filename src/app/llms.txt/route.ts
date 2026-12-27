

import { seoAlternates } from '@/lib/seo-alternates';
import { FEATURE_LIST, PRODUCT_DESCRIPTION } from '@/lib/seo-schema';

export const dynamic = 'force-static';

const url = (route: string) => seoAlternates(route).canonical;

function llmsText(): string {
  return [
    '# PostMine',
    '',
    `> ${PRODUCT_DESCRIPTION}`,
    '',
    'PostMine is a web app for X (Twitter): AI-assisted writing in your voice, reply discovery and drafting, scheduling and analytics, in one workspace.',
    '',
    '## Pages',
    '',
    `- [Home](${url('/')}): what PostMine does, its features and FAQ`,
    `- [Quickstart](${url('/docs')}): from sign-in to your first post`,
    `- [Pricing](${url('/')}#pricing): plans, starting free`,
    `- [Twitter Roast](${url('/twitter-roast')}): free post audit that rates the AI slop in up to 40 recent public posts of an X account`,
    `- [X Circle](${url('/x-circle')}): free Twitter interaction circle of the people an X account talks with most`,
    `- [Privacy Policy](${url('/privacy')})`,
    `- [Terms of Service](${url('/terms')})`,
    '',
    '## Shipped features',
    '',
    ...FEATURE_LIST.map((feature) => `- ${feature}`),
    '',
  ].join('\n');
}

export function GET(): Response {
  return new Response(llmsText(), {
    headers: { 'Content-Type': 'text/plain; charset=utf-8' },
  });
}
