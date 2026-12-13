



export const BASE =
  process.env.NEXT_PUBLIC_ORIGIN?.trim().replace(/\/$/, '') || 'https://postmine.tech';



export const siteOriginFor = (requestOrigin: string): string =>
  process.env.NEXT_PUBLIC_ORIGIN?.trim().replace(/\/$/, '') || requestOrigin;



type Alternates = {
  canonical: string;
  languages: Record<string, string>;
};

/**
 * English canonical; x-default is the same canonical URL (a locale-less URL would redirect).
 *
 * @param route app route WITHOUT the locale segment, leading slash, e.g. '/docs' or '/'
 */
export function seoAlternates(route: string): Alternates {
  const suffix = route === '/' ? '' : route;
  const canonical = `${BASE}/en${suffix}`;
  return {
    canonical,
    languages: {
      en: canonical,
      'x-default': canonical,
    },
  };
}

/** OpenGraph locale code for the product's only locale. */
export function ogLocale(): 'en_US' {
  return 'en_US';
}
