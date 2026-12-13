


// ─── SEO tab ──────────────────────────────────────────────────────────────────

/** The 4 PageSpeed/Lighthouse category scores, normalised to 0..100 ints. */
export interface CategoryScores {
  performance: number | null;
  accessibility: number | null;
  bestPractices: number | null;
  seo: number | null;
}

/** Lab Core Web Vital (one per metric). `passed` = numericValue within the standard
 *  "good" threshold; `displayValue` is Lighthouse's pre-formatted string (e.g. "2.1 s"). */
export interface CoreWebVital {
  /** Stable key the UI maps to an i18n label + the threshold copy. */
  key: 'lcp' | 'fcp' | 'tbt' | 'cls';
  displayValue: string | null;
  numericValue: number | null;
  /** Pass/fail vs the standard Core Web Vitals "good" threshold for this metric.
   *  Kept for the stored contract; the UI now renders the 3-band `cwvBand()` verdict
   *  instead (derived from numericValue, so old cached rows render the same). */
  passed: boolean | null;
}

/** Official web.dev 3-band verdict for a Core Web Vital. */
export type CwvBand = 'good' | 'ni' | 'poor';

/**
 * Official web.dev 3-band thresholds, `[goodMax, niMax]` per metric (VERIFIED 2026-06-27,
 * web.dev/articles/vitals): numericValue <= goodMax -> Good; <= niMax -> Needs-Improvement;
 * else Poor. TBT is Lighthouse's lab proxy for field responsiveness (no field INP in lab).
 * The single source of truth for both the band AND the legacy `passed` good-bound (pagespeed.ts).
 */
export const CWV_BANDS: Record<CoreWebVital['key'], readonly [number, number]> = {
  lcp: [2500, 4000], // ms
  fcp: [1800, 3000], // ms
  tbt: [200, 600], // ms
  cls: [0.1, 0.25], // unitless
};

/**
 * Map a CWV metric to its 3-band verdict from `numericValue` + `key`, via the shared
 * web.dev thresholds. Pure + backward-compatible: derived at render time from numericValue
 * (present on every cached row), so OLD rows that predate banding still render correctly.
 * Returns null when the metric is absent (numericValue === null).
 */
export function cwvBand(key: CoreWebVital['key'], numericValue: number | null): CwvBand | null {
  if (numericValue === null) return null;
  const [goodMax, niMax] = CWV_BANDS[key];
  if (numericValue <= goodMax) return 'good';
  if (numericValue <= niMax) return 'ni';
  return 'poor';
}

 
export interface AuditIssueLocale {
  title: string;
  /** Full explanation for the issue tooltip. Markdown links are flattened at render. */
  description?: string;
}

/** A failing Lighthouse audit surfaced in the SEO "Problems" list. */
export interface AuditIssue {
  id: string;
  title: string;
  

  description?: string;
  /** Severity band derived from the audit score (see pagespeed.ts severityOf). */
  severity: 'high' | 'medium' | 'low';
  

  byLocale?: Partial<Record<string, AuditIssueLocale>>;
}



export function issueStrings(
  issue: AuditIssue,
  locale: string,
): { title: string; description?: string } {
  const loc = issue.byLocale?.[locale];
  return {
    title: loc?.title ?? issue.title,
    description: loc?.description ?? issue.description,
  };
}



export type StrategyError = 'timeout' | 'quota' | 'error';

export interface SeoBlock {
  /** strategy=mobile category scores (PSI mobile is the canonical/headline run). */
  mobile: CategoryScores | null;
  /** strategy=desktop category scores. */
  desktop: CategoryScores | null;
  /** Lab CWV (LCP, FCP, TBT, CLS) from the mobile (primary) run - the toggle's "Mobile" set. */
  coreWebVitals: CoreWebVital[];
  

  coreWebVitalsDesktop: CoreWebVital[];
  /** Top failing audits (worst first), from the mobile run. */
  issues: AuditIssue[];
  

  mobileError?: StrategyError;
  desktopError?: StrategyError;
  

  pending?: boolean;
}

// ─── Technical tab ──────────────────────────────────────────────────────────────

/** Server/transport config from the raw fetch headers + PSI byte/DOM weight. */
export interface ServerConfig {
  server: string | null;
  status: number | null;
  encoding: string | null;
  /** Page transfer size in bytes (PSI total-byte-weight); text is the pre-formatted PSI string. */
  pageSizeBytes: number | null;
  pageSizeText: string | null;
  /** DOM element count (PSI dom-size / dom-size-insight); null when the audit is absent. */
  domSize: number | null;
  domSizeText: string | null;
  /** Whether the response carries a cache-control that permits caching. */
  cacheable: boolean | null;
}

export interface HeadingCounts {
  h1: number;
  h2: number;
  h3: number;
  h4: number;
}

/** An OpenGraph or Twitter card meta tag found in the page <head>. */
export interface SocialTag {
  kind: 'og' | 'twitter';
  /** The property/name attribute, e.g. "og:title" or "twitter:card". */
  property: string;
  content: string | null;
}

export interface TechnicalBlock {
  /** Composite 0..100 from PSI SEO + Best-Practices (see pagespeed.ts onPageScore). */
  onPageScore: number | null;
  server: ServerConfig;
  headings: HeadingCounts;
  socialTags: SocialTag[];
}

// ─── GEO tab ──────────────────────────────────────────────────────────────────

/** The 10 GEO signals. Keys are stable; the UI maps each to an i18n label. */
export type GeoSignalKey =
  | 'structured_data'
  | 'meta_description'
  | 'heading_structure'
  | 'content_depth'
  | 'canonical_url'
  | 'robots_txt'
  | 'llms_txt'
  | 'sitemap_xml'
  | 'language_attribute'
  | 'content_readability';

export interface GeoSignal {
  key: GeoSignalKey;
  passed: boolean;
  

  measured?: boolean;
}

export interface SiteFile {
  kind: 'robots' | 'llms' | 'sitemap';
  found: boolean;
  sizeBytes: number | null;
}

export interface GeoBlock {
  /** Best-current-understanding signals (no ratified GEO standard) - Pass/Fix. */
  checklist: GeoSignal[];
  files: SiteFile[];
}

 

/** Ordered audit milestones persisted for status consumers. */
export const AUDIT_STAGES = [
  'loading_site',
  'pagespeed_mobile',
  'pagespeed_desktop',
  'onpage',
  'site_files',
] as const;
export type AuditStage = (typeof AUDIT_STAGES)[number];

// ─── assembled result ───────────────────────────────────────────────────────────

export type AuditStatus = 'running' | 'done' | 'error';

/** The full audit payload assembled by the route and persisted/returned. */
export interface AuditResult {
  url: string;
  status: AuditStatus;
  /** Headline score (mobile Performance, fallback desktop) - mirrors project_audit_results.score. */
  score: number | null;
  auditedAt: string | null;
  seo: SeoBlock | null;
  technical: TechnicalBlock | null;
  geo: GeoBlock | null;
  /** Set when status === 'error'. */
  error?: string | null;
}

 
 
export interface AuditApiState {
  status: 'no_project' | 'none' | 'running' | 'done' | 'error';
  units: {
    technical: { status: 'queued' | 'running' | 'done' | 'failed' };
    geo: { status: 'queued' | 'running' | 'done' | 'failed' };
    psi_mobile: {
      status: 'queued' | 'running' | 'done' | 'retrying' | 'failed' | 'skipped';
      reason?: 'timeout' | 'quota' | 'error';
    };
    psi_desktop: {
      status: 'queued' | 'running' | 'done' | 'retrying' | 'failed' | 'skipped';
      reason?: 'timeout' | 'quota' | 'error';
    };
  };
  audit: AuditResult | null;
  lastAudited: string | null;
  stage: string | null;
  /** Existing compatibility field: locale used for localized Lighthouse issue text. */
  locale: string | null;
}

/**
 * Does an audit show a PARTIAL PSI failure that the client will automatically re-audit?
 * Shared by the cache writer and client retry decision so the cache never freezes an
 * artifact that the UI considers recoverably degraded.
 */

