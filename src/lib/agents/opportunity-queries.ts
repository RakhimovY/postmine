/** Ordered Customer Research queries; only the gateway renders provider syntax. */
import type { ProductProfile } from '@/lib/projects/project-body-schema';
import { buildXQuery, sanitizeXQueryTerm, X_HANDLE } from '@/lib/x-gateway/query';
import type { XQueryInput } from '@/lib/x-gateway/query';

/** Accept a stored bare handle, @handle or public X profile URL; reject operator input. */
export function extractXHandle(raw: string): string {
  if (!raw) return '';
  const candidate = raw
    .replace(/^https?:\/\/(www\.)?(x|twitter)\.com\//i, '')
    .replace(/^@/, '')
    .split(/[/?#]/)[0]
    .trim();
  return X_HANDLE.test(candidate) ? candidate : '';
}

/** Name/handle, category and pain terms, in the existing narrow-to-broad order. */
export function buildCustomerResearchQueries(profile: ProductProfile): XQueryInput[] {
  const queries: XQueryInput[] = [];
  const seen = new Set<string>();
  const add = (input: XQueryInput) => {
    const query: XQueryInput = { ...input, excludeRetweets: true, lang: 'en',
      order: ['terms', 'phrases', 'anyOf', 'mention', 'excludeRetweets', 'lang'] };
    const rendered = buildXQuery(query);
    if (!rendered.ok || seen.has(rendered.query.toLowerCase())) return;
    seen.add(rendered.query.toLowerCase());
    queries.push(query);
  };
  const name = sanitizeXQueryTerm(profile.name || '');
  const handle = extractXHandle(profile.socials?.x ?? '');
  if (name && handle) add({ anyOf: [[{ phrase: name }, { mention: handle }]] });
  else if (name) add({ phrases: [name] });
  else if (handle) add({ mention: handle });

  const categories = (profile.category || '').split(/[,/]/)
    .map(sanitizeXQueryTerm).filter(Boolean).slice(0, 2);
  for (const category of categories) add({ phrases: [category] });
  const pains = (profile.pain_terms || []).map(sanitizeXQueryTerm)
    .filter((pain) => pain && !categories.includes(pain)).slice(0, 3);
  for (const pain of pains) add({ phrases: [pain] });
  if (categories[0]) add({ terms: [categories[0], 'alternative'] });
  return queries;
}
