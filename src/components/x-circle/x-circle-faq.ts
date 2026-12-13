import { getTranslations } from 'next-intl/server';
import type { FaqEntry } from '@/lib/seo-schema';
import type { FaqNamespace } from '@/components/landing/landing-sections';



export const X_CIRCLE_FAQ_NAMESPACE = 'xCircle.faq' satisfies FaqNamespace;

export async function xCircleFaqItems(locale: string): Promise<FaqEntry[]> {
  const t = await getTranslations({ locale, namespace: X_CIRCLE_FAQ_NAMESPACE });
  return t.raw('items') as FaqEntry[];
}
