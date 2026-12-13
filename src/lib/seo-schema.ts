


import { BASE, seoAlternates } from '@/lib/seo-alternates';
import { CONTACT_EMAIL } from '@/lib/config';
import { SOCIALS } from '@/components/public/socials';
import { extensionInstallUrl } from '@/lib/extension-availability';

const SCHEMA_CONTEXT = 'https://schema.org' as const;

/** Stable @id for the Organization node, referenced (not re-declared) elsewhere. */
export const ORGANIZATION_ID = `${BASE}/#organization`;

 
export const PRODUCT_DESCRIPTION =
  'Write X posts in your voice, schedule them, reply in Feeds and Mentions, and track what grows your account. Start free.';

 
export const TITLE_TEMPLATE = '%s | PostMine';

/** Full page title for surfaces Next does not template (OpenGraph, Twitter, absolute titles). */
export function brandedTitle(pageName: string): string {
  return TITLE_TEMPLATE.replace('%s', pageName);
}

/**
 * Shipped features named in SoftwareApplication.featureList, by landing.featureSections key.
 * An explicit allow-list: a new landing item (a coming-soon one included) never reaches
 * structured data until it is added here.
 */
export const FEATURE_LIST_KEYS = ['composer', 'queue', 'feeds', 'mentions', 'myReplies', 'analytics'] as const;

/** featureList from the landing feature titles (raw messages; `<accent>` tags stripped). */
export function featureListFrom(
  items: Record<(typeof FEATURE_LIST_KEYS)[number], { title: string }>,
): string[] {
  return FEATURE_LIST_KEYS.map((key) => items[key].title.replace(/<\/?accent>/g, ''));
}

/** A render-ready schema.org node (has `@context`). */
type JsonLdObject = Record<string, unknown>;

/** Wrap a single node with `@context` for standalone rendering. */
export function jsonLd(node: JsonLdObject): JsonLdObject {
  return { '@context': SCHEMA_CONTEXT, ...node };
}

/** Wrap multiple nodes into one `@graph` document (one <script> for the page). */
export function jsonLdGraph(...nodes: JsonLdObject[]): JsonLdObject {
  return { '@context': SCHEMA_CONTEXT, '@graph': nodes };
}



export function organizationSchema(): JsonLdObject {
  const sameAs = Array.from(new Set(SOCIALS.map((s) => s.url)));

  return {
    '@type': 'Organization',
    '@id': ORGANIZATION_ID,
    name: 'PostMine',
    legalName: 'Rakhimov IE',
    url: seoAlternates('/').canonical,
    logo: `${BASE}/icons/icon-512.png`,
    description: PRODUCT_DESCRIPTION,
    sameAs,
    contactPoint: {
      '@type': 'ContactPoint',
      email: CONTACT_EMAIL,
      contactType: 'customer support',
    },
  };
}

 
export function websiteSchema(): JsonLdObject {
  return {
    '@type': 'WebSite',
    '@id': `${BASE}/#website`,
    name: 'PostMine',
    url: seoAlternates('/').canonical,
    publisher: { '@id': ORGANIZATION_ID },
  };
}



export function webApplicationSchema(input: { name: string; route: string; description: string }): JsonLdObject {
  return {
    '@type': 'WebApplication',
    name: input.name,
    url: seoAlternates(input.route).canonical,
    description: input.description,
    applicationCategory: 'SocialNetworkingApplication',
    operatingSystem: 'Web',
    offers: { '@type': 'Offer', price: '0', priceCurrency: 'USD' },
    publisher: { '@type': 'Organization', '@id': ORGANIZATION_ID, name: 'PostMine', url: seoAlternates('/').canonical },
  };
}

/** One pricing tier, resolved by the page from TIERS (price) + i18n (name). */
export type SchemaOffer = {
  /** Display name, e.g. "Free" / "Pro". */
  name: string;
  /** Numeric price as a string, no currency symbol, e.g. "29". */
  price: string;
};

/**
 * SoftwareApplication node for the product (home page).
 *
 * `offers` is an AggregateOffer spanning the tier price range, with each tier
 * nested as an Offer. `aggregateRating` is omitted on purpose - no public reviews
 * exist yet, and fabricating a rating is a schema-spam violation (follow-up: add
 * once real reviews/testimonials ship).
 */
export function softwareApplicationSchema(input: {
  offers: SchemaOffer[];
  /** Shipped feature names, from featureListFrom(). */
  featureList: string[];
  /** Absolute URL of the representative English OG image. */
  image?: string;
}): JsonLdObject {
  const { offers, featureList, image } = input;
  const url = seoAlternates('/').canonical;
  const prices = offers.map((o) => Number(o.price)).filter((n) => Number.isFinite(n));

  const node: JsonLdObject = {
    '@type': 'SoftwareApplication',
    name: 'PostMine',
    url,
    description: PRODUCT_DESCRIPTION,
    applicationCategory: 'BusinessApplication',
    operatingSystem: 'Web',
    publisher: { '@id': ORGANIZATION_ID },
    featureList,
    offers: {
      '@type': 'AggregateOffer',
      priceCurrency: 'USD',
      lowPrice: String(Math.min(...prices)),
      highPrice: String(Math.max(...prices)),
      offerCount: offers.length,
      offers: offers.map((o) => ({
        '@type': 'Offer',
        name: o.name,
        price: o.price,
        priceCurrency: 'USD',
        url: `${url}#pricing`,
      })),
    },
  };

  if (image) node.image = image;
  return node;
}



export function extensionApplicationSchema(): JsonLdObject | null {
  const url = extensionInstallUrl();
  if (!url) return null;
  return {
    '@type': 'SoftwareApplication',
    name: 'PostMine Chrome extension for X',
    url,
    applicationCategory: 'BrowserApplication',
    operatingSystem: 'Chrome',
    publisher: { '@id': ORGANIZATION_ID },
  };
}

/** One FAQ question/answer pair (from landing.faq.items). */
export type FaqEntry = { q: string; a: string };

/** FAQPage node from the landing FAQ. Answers are plain text (no HTML). */
export function faqPageSchema(items: FaqEntry[]): JsonLdObject {
  return {
    '@type': 'FAQPage',
    mainEntity: items.map((it) => ({
      '@type': 'Question',
      name: it.q,
      acceptedAnswer: {
        '@type': 'Answer',
        text: it.a,
      },
    })),
  };
}

/** One breadcrumb step: an English label + the route it points at ('/' = home). */
export type BreadcrumbStep = { name: string; route: string };

/** BreadcrumbList node with absolute English canonical URLs. */
export function breadcrumbSchema(steps: BreadcrumbStep[]): JsonLdObject {
  return {
    '@type': 'BreadcrumbList',
    itemListElement: steps.map((step, i) => ({
      '@type': 'ListItem',
      position: i + 1,
      name: step.name,
      item: seoAlternates(step.route).canonical,
    })),
  };
}
