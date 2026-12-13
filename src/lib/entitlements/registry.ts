


export type FeatureTier = 'free' | 'paid';

/** The 6 project-docs taxonomy kinds (Column 1). */
export type DocKind =
  | 'product_information'
  | 'customer_research'
  | 'brand_voice'
  | 'competitor_analysis'
  | 'marketing_strategy'
  | 'llms_txt';

export interface DocEntry {
  kind: DocKind;
  tier: FeatureTier;
  /** Canonical EN title persisted to project_documents.title (the write-side SSOT). */
  title: string;
  /** i18n key under the `dashboard.info` namespace, e.g. `docs.brand_voice`. */
  titleKey: string;
}

/**
 * The ordered doc taxonomy. Array order IS the Column-1 display order, so the UI maps
 * this directly. Tiers/titles here are the single source the parse pipeline and the
 * competitor job stamp into `project_documents` (is_free/title), and that the doc-open
 * route then gates on (defense-in-depth: it re-reads the persisted is_free).
 */
export const DOC_REGISTRY: readonly DocEntry[] = [
  { kind: 'product_information', tier: 'free', title: 'Product Information', titleKey: 'docs.product_information' },
  { kind: 'customer_research', tier: 'free', title: 'Customer Research', titleKey: 'docs.customer_research' },
  { kind: 'brand_voice', tier: 'free', title: 'Brand Voice', titleKey: 'docs.brand_voice' },
  { kind: 'competitor_analysis', tier: 'free', title: 'Competitor Analysis', titleKey: 'docs.competitor_analysis' },
  { kind: 'marketing_strategy', tier: 'free', title: 'Marketing Strategy', titleKey: 'docs.marketing_strategy' },
  { kind: 'llms_txt', tier: 'free', title: 'llms.txt', titleKey: 'docs.llms_txt' },
] as const;

/** Derived `kind -> entry` lookup for O(1) access by the server consumers. */
export const DOC_BY_KIND: Record<DocKind, DocEntry> = Object.fromEntries(
  DOC_REGISTRY.map((entry) => [entry.kind, entry]),
) as Record<DocKind, DocEntry>;

/**
 * Namespacing scheme: a doc kind participates in the generic feature gate under the
 * key `doc:<kind>` (e.g. `doc:brand_voice`). Non-doc feature families pick their own
 * `family:key` namespace when they register in FEATURE_TIERS. The bare kind string is
 * intentionally NOT a registered key (so it falls through to the safe-default).
 */
export function docFeatureKey(kind: DocKind): string {
  return `doc:${kind}`;
}

/**
 * The generic, extensible feature -> tier map. Doc kinds are folded in under their
 * namespaced key so a doc's tier has ONE source (DOC_REGISTRY). Register future
 * non-doc features here, e.g. `'analytics:export': 'paid'`.
 */
const FEATURE_TIERS: Record<string, FeatureTier> = {
  ...Object.fromEntries(DOC_REGISTRY.map((entry) => [docFeatureKey(entry.kind), entry.tier])),
   
  // public site, nothing user-private, and is a top-of-funnel hook. (Safe-default is
  // paid, so each sub-tab opts into free explicitly.)
  'analytics:seo': 'free',
  'analytics:technical': 'free',
  'analytics:geo': 'free',
  // Connecting a publication target is free. Publication consent and target ownership are
  // enforced by the canonical composer/posts pipeline.
  'publishing:connections': 'free',
};

/**
 * The tier for any feature key. SAFE-DEFAULT: an unregistered key is `'paid'`, so a
 * new surface stays locked until it explicitly opts into `'free'` in this registry.
 */
export function featureTier(key: string): FeatureTier {
  return FEATURE_TIERS[key] ?? 'paid';
}

/** Pure client predicate: is this feature free? (Unknown -> false, i.e. paid.) */
export function isFreeFeature(key: string): boolean {
  return featureTier(key) === 'free';
}

/**
 * Persisted fields for a doc kind, derived from the registry SSOT. The parse pipeline
 * and the competitor job feed these into upsertProjectDocument so `title`/`is_free`
 * are never hardcoded at the call site.
 */
export function docPersistFields(kind: DocKind): { title: string; isFree: boolean } {
  const entry = DOC_BY_KIND[kind];
  return { title: entry.title, isFree: entry.tier === 'free' };
}



export const LIMITS = { competitorsFree: 5, projects: { free: 1, pro: 1 } } as const;



export function competitorLimit(hasAccess: boolean): number | null {
  return hasAccess ? null : LIMITS.competitorsFree;
}
