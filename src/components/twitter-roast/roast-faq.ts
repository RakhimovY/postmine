import { getTranslations } from 'next-intl/server';
import type { FaqEntry } from '@/lib/seo-schema';
import type { FaqNamespace } from '@/components/landing/landing-sections';



export const ROAST_FAQ_NAMESPACE = 'postAudit.faq' satisfies FaqNamespace;

export async function roastFaqItems(locale: string): Promise<FaqEntry[]> {
  const t = await getTranslations({ locale, namespace: ROAST_FAQ_NAMESPACE });
  return t.raw('items') as FaqEntry[];
}
