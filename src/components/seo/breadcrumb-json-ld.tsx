


import type { ReactElement } from 'react';
import { getTranslations } from 'next-intl/server';
import { JsonLd } from './json-ld';
import { breadcrumbSchema, jsonLd } from '@/lib/seo-schema';

/** Non-home public pages that carry a breadcrumb (matches the `breadcrumbs` keys). */
export type BreadcrumbPage = 'docs' | 'legal' | 'privacy' | 'terms' | 'changelog' | 'login' | 'twitterRoast' | 'xCircle';

const ROUTE: Record<BreadcrumbPage, string> = {
  docs: '/docs',
  legal: '/legal',
  privacy: '/privacy',
  terms: '/terms',
  changelog: '/changelog',
  login: '/login',
  twitterRoast: '/twitter-roast',
  xCircle: '/x-circle',
};

export async function BreadcrumbJsonLd({
  locale,
  page,
}: {
  locale: string;
  page: BreadcrumbPage;
}): Promise<ReactElement> {
  const t = await getTranslations({ locale, namespace: 'breadcrumbs' });
  const schema = jsonLd(
    breadcrumbSchema([
      { name: t('home'), route: '/' },
      { name: t(page), route: ROUTE[page] },
    ]),
  );
  return <JsonLd schema={schema} />;
}
