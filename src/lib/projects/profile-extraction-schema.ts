


import { z } from 'zod';
import { CATEGORY_OPTIONS } from './category-options';
import {
  brandVoiceSchema,
  outreachLanguagesSchema,
  type PrimarySearchEvidence,
  productProfileSchema,
  publicCopyLanguagesSchema,
  serviceRegionsSchema,
} from './project-body-schema';

/** Minimum grounded (cited) pains a rung must yield to be ACCEPTED; below this the ladder escalates. */
export const MIN_CITED_PAINS = 3;

/**
 * Minimum length (chars, after normalization) for a citation to count. A citation must be a substantial
 * verbatim fragment - a 1-3 char citation ("no", "ai") is a substring of almost any page and would let
 * an ungrounded pain pass. 12 clears real page phrases ("No context switching" = 20) while blocking
 * trivial matches. Beyond the spec's bare-substring rule; a deliberate hardening (see key_decisions).
 */
export const MIN_CITATION_CHARS = 12;

 
export const CONTENT_KINDS = ['product', 'loader', 'access_wall', 'non_product'] as const;

/**
 * A markdown this size or larger is "substantial": an empty description here signals an under-performing
 * rung (D: a soft failure that escalates once). A tiny page legitimately yields a thin profile, so the
 * description gate does not fire below this. Dory's stored markdown is ~4KB.
 */
export const SUBSTANTIAL_MARKDOWN_CHARS = 500;

/** One extracted pain: a search phrase + the verbatim page fragment it is grounded in. */
export const painItemSchema = z.object({
  term: z.string(),
  citation: z
    .string()
    .describe('A verbatim fragment copied from the page markdown that this pain follows from.'),
});

export const outreachLanguageItemSchema = z.object({
  language: outreachLanguagesSchema.element,
  citation: z
    .string()
    .describe(
      'A verbatim fragment that explicitly supports using this language for customer communication or outreach.',
    ),
});

export const serviceRegionItemSchema = z.object({
  region: serviceRegionsSchema.element,
  citation: z
    .string()
    .describe('A verbatim fragment that explicitly names this market or service area.'),
});

export const primarySearchEvidenceItemSchema = z.object({
  value: z.string().trim().min(1),
  citation: z
    .string()
    .describe('A verbatim source fragment that supports this primary commercial claim.'),
});

export const primarySearchEvidenceExtractionSchema = z.object({
  offer: primarySearchEvidenceItemSchema,
  icp: primarySearchEvidenceItemSchema,
  problem: primarySearchEvidenceItemSchema,
});

/**
 * The extraction-side profile schema: productProfileSchema with extraction-only overrides -
 *   - brand_voice.public_copy_languages => required and non-empty for every new parse;
 *   - brand_voice.outreach_languages + service_regions => normalized value + verbatim citation items;
 *   - primary_search_evidence => one cited commercial offer, ICP, and problem for search;
 *   - pain_terms => { term, citation }[] (grounded derivation with evidence);
 *   - category   => a required enum (no "" escape) so the model must classify.
 * Every other field is inherited unchanged.
 */
export const profileExtractionSchema = productProfileSchema.extend({
  socials: z.object({
    x: z.string().default(''),
    linkedin: z.string().default(''),
    github_link: z.string().describe('A GitHub link found in the site public copy. Omit if none.').optional(),
    other: z.array(z.string()).default([]),
  }).default({ x: '', linkedin: '', other: [] }),
  brand_voice: brandVoiceSchema.extend({
    public_copy_languages: publicCopyLanguagesSchema.min(1),
    outreach_languages: z.array(outreachLanguageItemSchema).default([]),
    service_regions: z.array(serviceRegionItemSchema).default([]),
  }),
  primary_search_evidence: z.preprocess(
    (value) => (value === null ? undefined : value),
    primarySearchEvidenceExtractionSchema.optional(),
  ),
  testimonial_candidates: z.array(z.object({
    quote: z.string(),
    source_page: z.string(),
  })).max(8).optional(),
  pain_terms: z
    .array(painItemSchema)
    .describe(
      '3 to 8 short search phrases a frustrated user would type, DERIVED from the problems this site claims to solve. Each MUST include a verbatim citation from the page.',
    )
    .default([]),
  category: z
    .enum(CATEGORY_OPTIONS)
    .describe('Always pick the SINGLE closest-fit category from the list; never empty.'),
  content_kind: z
    .enum(CONTENT_KINDS)
    .describe(
      'Classify the source as product, loader, access_wall, or non_product. A loader/navigation/session shell is never product.',
    ),
  content_kind_evidence: z
    .string()
    .min(1)
    .describe('A verbatim source fragment that proves the content_kind verdict.'),
});

export type ProfileExtraction = z.infer<typeof profileExtractionSchema>;

/** The key extractive fields whose emptiness is worth logging (names only, never content). */
const KEY_FIELDS = [
  'name',
  'tagline',
  'one_liner',
  'description',
  'icp',
  'value_prop',
  'features',
  'primary_search_evidence',
  'pain_terms',
  'competitor_names',
] as const;

/** The deterministic verdict of grading one extraction against its source markdown. */
export interface ExtractionGrade {
  /** The grounded (cited) pain TERMS, mapped to the stored string[] shape. */
  pains: string[];
  /** Search languages: grounded outreach first, otherwise the grounded public-copy fallback. */
  searchLanguages: Array<'en' | 'ru' | 'other' | 'unknown'>;
  /** Which grounded fact supplied searchLanguages. */
  searchLanguageSource: 'outreach' | 'public_copy';
  /** Grounded service-area labels mapped to the stored string array. */
  serviceRegions: string[];
  /** The citation-validated primary commercial framing, ready for the stored profile. */
  primarySearchEvidence: PrimarySearchEvidence | undefined;
  /** Whether offer, ICP, and problem all carry substantial verbatim source citations. */
  primarySearchEvidenceGrounded: boolean;
  /** How many pains the rung returned before citation validation. */
  painsRaw: number;
  /** How many survived citation validation. */
  painsCitedOk: number;
  /** How many were dropped for a missing / non-verbatim citation. */
  painsDroppedNoCitation: number;
  /** Which KEY_FIELDS came back empty (field NAMES only). */
  emptyFields: string[];
  /** True when cited pains, a grounded primary framing, content kind, and substantial-page description clear the quality bar. */
  accepted: boolean;
  /** Model verdict, safe to log because it is an enum rather than source content. */
  contentKind: ProfileExtraction['content_kind'];
  /** Whether content_kind_evidence is a substantial verbatim source fragment. */
  contentKindEvidenceGrounded: boolean;
  /** Why the rung was rejected (drives escalation logs), or null when accepted. */
  retryReason:
    | 'non_product'
    | 'content_kind_ungrounded'
    | 'pains_insufficient'
    | 'empty_description'
    | 'primary_evidence_incomplete'
    | null;
}

/** Normalize a string for citation matching: lowercase + collapse all whitespace runs to one space. */
export function normalizeForCitation(s: string): string {
  return s.toLowerCase().replace(/\s+/g, ' ').trim();
}

/** True when a pain's citation is a substantial verbatim fragment of the (normalized) markdown. */
function citationIsGrounded(citation: string, normalizedMarkdown: string): boolean {
  const norm = normalizeForCitation(citation);
  if (norm.length < MIN_CITATION_CHARS) return false;
  return normalizedMarkdown.includes(norm);
}

const OUTREACH_LANGUAGE_MARKERS = {
  en: ['english'],
  ru: ['russian'],
} as const;

const OUTREACH_INTENT_MARKERS = [
  'support',
  'customer service',
  'community',
  'outreach',
  'reply',
  'respond',
  'communication',
] as const;

function citationGroundsOutreachLanguage(
  language: string,
  normalizedCitation: string,
): boolean {
  if (language !== 'en' && language !== 'ru') return false;
  return (
    OUTREACH_LANGUAGE_MARKERS[language].some((marker) => normalizedCitation.includes(marker)) &&
    OUTREACH_INTENT_MARKERS.some((marker) => normalizedCitation.includes(marker))
  );
}

function citationNamesRegion(region: string, normalizedCitation: string): boolean {
  const normalizedRegion = normalizeForCitation(region);
  if (!normalizedRegion) return false;
  const escapedRegion = normalizedRegion.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const locationOnly = /(?:found(?:ed|ing)|headquarter(?:ed|s)?|office)/u;
  const serviceIntent = [
    'available',
    'serv(?:e|es|ed|ing)',
    'operat(?:e|es|ed|ing)',
    'deliver(?:s|ed|ing|y)?',
  ].join('|');
  const locativeRegion = [
    `(?:in|to|across|throughout)\\s+(?:the\\s+)?(?:[(\"']\\s*)?${escapedRegion}`,
  ].join('|');
  const serviceClaim = new RegExp(
    `(?:^|[^\\p{L}\\p{N}_])(?:${serviceIntent})(?![\\p{L}\\p{N}_])[^.!?;]{0,64}?(?:${locativeRegion})(?=$|[^\\p{L}\\p{N}_])`,
    'u',
  );

  return normalizedCitation
    .split(/[.!?;]+/u)
    .some((clause) => !locationOnly.test(clause) && serviceClaim.test(clause));
}

function groundedUnique<T extends string>(
  items: readonly { value: T; citation: string }[],
  normalizedMarkdown: string,
  citationGroundsClaim: (value: T, normalizedCitation: string) => boolean,
): T[] {
  const out: T[] = [];
  const seen = new Set<string>();
  for (const item of items) {
    const value = item.value.trim() as T;
    const key = value.toLowerCase();
    const normalizedCitation = normalizeForCitation(item.citation);
    if (
      !value ||
      seen.has(key) ||
      !citationIsGrounded(item.citation, normalizedMarkdown) ||
      !citationGroundsClaim(value, normalizedCitation)
    ) continue;
    seen.add(key);
    out.push(value);
  }
  return out;
}

const PROFILE_LANGUAGE_ORDER = ['en', 'ru', 'other', 'unknown'] as const;

function canonicalProfileLanguages(
  values: readonly ('en' | 'ru' | 'other' | 'unknown')[],
): Array<'en' | 'ru' | 'other' | 'unknown'> {
  return PROFILE_LANGUAGE_ORDER.filter((language) => values.includes(language));
}

function groundedPrimarySearchEvidence(
  value: ProfileExtraction['primary_search_evidence'],
  normalizedMarkdown: string,
): PrimarySearchEvidence | undefined {
  if (!value) return undefined;
  const claims = [value.offer, value.icp, value.problem];
  if (claims.some((claim) => !claim.value.trim() || !citationIsGrounded(claim.citation, normalizedMarkdown))) {
    return undefined;
  }
  return {
    offer: value.offer.value.trim(),
    icp: value.icp.value.trim(),
    problem: value.problem.value.trim(),
  };
}

/**
 * Grade one extraction deterministically: validate each pain's citation against the source markdown,
 * drop the ungrounded ones, and decide whether the rung is good enough to accept. Pure (no LLM, no IO):
 * the ladder's accept gate calls this per rung, and extract-profile calls it again on the winner to map
 * the validated pains down to the stored ProductProfile.
 */
export function gradeExtraction(ext: ProfileExtraction, markdown: string): ExtractionGrade {
  const normalizedMarkdown = normalizeForCitation(markdown);
  const contentKindEvidenceGrounded = citationIsGrounded(
    ext.content_kind_evidence,
    normalizedMarkdown,
  );
  const raw = ext.pain_terms ?? [];
  const cited: string[] = [];
  for (const p of raw) {
    const term = (p.term ?? '').trim();
    if (term.length === 0) continue;
    if (citationIsGrounded(p.citation ?? '', normalizedMarkdown)) cited.push(term);
  }
  const painsCitedOk = cited.length;
  const painsDroppedNoCitation = raw.length - painsCitedOk;
  const explicitOutreachLanguages = canonicalProfileLanguages(groundedUnique(
    (ext.brand_voice.outreach_languages ?? []).map((item) => ({
      value: item.language,
      citation: item.citation,
    })),
    normalizedMarkdown,
    citationGroundsOutreachLanguage,
  ));
  const publicCopyLanguages = canonicalProfileLanguages(
    ext.brand_voice.public_copy_languages ?? [],
  );
  const searchLanguageSource = explicitOutreachLanguages.length > 0
    ? 'outreach' as const
    : 'public_copy' as const;
  const searchLanguages = explicitOutreachLanguages.length > 0
    ? explicitOutreachLanguages
    : publicCopyLanguages;
  const serviceRegions = groundedUnique(
    (ext.brand_voice.service_regions ?? []).map((item) => ({
      value: item.region,
      citation: item.citation,
    })),
    normalizedMarkdown,
    citationNamesRegion,
  );
  const primarySearchEvidence = groundedPrimarySearchEvidence(
    ext.primary_search_evidence,
    normalizedMarkdown,
  );
  const primarySearchEvidenceGrounded = primarySearchEvidence !== undefined;

  const emptyFields = KEY_FIELDS.filter((f) => {
    if (f === 'pain_terms') return painsCitedOk === 0;
    if (f === 'primary_search_evidence') return !primarySearchEvidenceGrounded;
    const v = (ext as Record<string, unknown>)[f];
    if (Array.isArray(v)) return v.length === 0;
    return typeof v === 'string' ? v.trim().length === 0 : v == null;
  });

  let accepted = true;
  let retryReason: ExtractionGrade['retryReason'] = null;
  if (ext.content_kind !== 'product') {
    accepted = false;
    retryReason = 'non_product';
  } else if (!contentKindEvidenceGrounded && painsCitedOk < MIN_CITED_PAINS) {
    accepted = false;
    retryReason = 'content_kind_ungrounded';
  } else if (painsCitedOk < MIN_CITED_PAINS) {
    accepted = false;
    retryReason = 'pains_insufficient';
  } else if (!primarySearchEvidenceGrounded) {
    accepted = false;
    retryReason = 'primary_evidence_incomplete';
  } else if (
    (ext.description ?? '').trim().length === 0 &&
    markdown.length >= SUBSTANTIAL_MARKDOWN_CHARS
  ) {
    accepted = false;
    retryReason = 'empty_description';
  }

  return {
    pains: cited,
    searchLanguages,
    searchLanguageSource,
    serviceRegions,
    primarySearchEvidence,
    primarySearchEvidenceGrounded,
    painsRaw: raw.length,
    painsCitedOk,
    painsDroppedNoCitation,
    emptyFields,
    accepted,
    contentKind: ext.content_kind,
    contentKindEvidenceGrounded,
    retryReason,
  };
}
