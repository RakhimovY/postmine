


import 'server-only';
import {
  generateObjectWithLadderVerbose,
  PARSE_LADDER,
  type RungAttempt,
} from '@/lib/adapt/generate-with-ladder';
import { CATEGORY_OPTIONS } from '@/lib/projects/category-options';
import { productProfileSchema, type ProductProfile } from '@/lib/projects/project-body-schema';
import {
  profileExtractionSchema,
  gradeExtraction,
  MIN_CITED_PAINS,
  type ProfileExtraction,
} from '@/lib/projects/profile-extraction-schema';
import { logEvent } from '@/lib/log';
import { assessProfileReadiness } from '@/lib/agents/readiness';
import { recordParseRung } from '@/lib/metrics/parse-call-metrics';
import { detectScript } from '@/lib/text/detect-script';
import { nicheSlugsForCategory } from '@/lib/agents/content-contracts';
import { hasContiguousSourceRun } from '@/lib/composer/source-independence';



export interface ProfileExtractionContext {
  workspaceId: string | null;
  /** Pages actually fetched into the markdown; model-attributed testimonial sources must match. */
  sourcePages?: readonly string[];
  /** Read-only observation seam for the real-site harness. Never persists by itself. */
  onRungAttempt?: (attempt: RungAttempt) => void;
  onRung?: (observation: ProfileRungObservation) => void;
}

export interface ProfileRungObservation {
  rung: number;
  model: string;
  durationMs: number;
  outcome: 'accepted' | 'rejected' | 'error';
  reason: string | null;
  painsRaw: number;
  painsCited: number;
}

/** Shared cross-surface name for a parsed profile ladder whose final object failed the quality gate. */
export const PROFILE_QUALITY_REJECTED = 'profile_quality_rejected' as const;
export type ProfileExtractionOutcome = 'accepted' | typeof PROFILE_QUALITY_REJECTED;
export type ProfileContentKind = ProfileExtraction['content_kind'];

/** Profile-extraction generation budget (each doc carries its own budget in doc-engine). */
export const PROFILE_MAX_TOKENS = 3_000;
/** One parse invokes exactly one existing ladder, so this remains the absolute profile-call ceiling. */


type Step3FactField = 'one_liner' | 'icp' | 'pain_terms' | 'value_prop';

function normalizeStep3Facts(
  ext: ProfileExtraction,
  markdown: string,
): { extraction: ProfileExtraction; removedFields: Step3FactField[] } {
  const removedFields: Step3FactField[] = [];
  const normalize = (field: Exclude<Step3FactField, 'pain_terms'>, value: string): string => {
    if (!hasContiguousSourceRun(value, markdown)) return value;
    removedFields.push(field);
    return '';
  };
  const painTerms = ext.pain_terms.filter((pain) => {
    if (!hasContiguousSourceRun(pain.term, markdown)) return true;
    if (!removedFields.includes('pain_terms')) removedFields.push('pain_terms');
    return false;
  });
  return {
    extraction: {
      ...ext,
      one_liner: normalize('one_liner', ext.one_liner),
      icp: normalize('icp', ext.icp),
      pain_terms: painTerms,
      value_prop: normalize('value_prop', ext.value_prop),
    },
    removedFields,
  };
}

export const PROFILE_SYSTEM_PROMPT = [
  "You extract structured product info from a product website's markdown.",
  'Output a JSON object matching the schema exactly.',
  'The markdown may contain one or two clearly delimited scraper candidates for the SAME URL. Treat them as alternative renderings, not separate products.',
  'content_kind: classify the usable source as product, loader, access_wall, or non_product. Navigation labels, session restoration, authentication prompts, loading status, and empty app chrome without actual product facts are loader, not product.',
  'content_kind_evidence: copy one VERBATIM fragment from the markdown that proves content_kind. Never invent or paraphrase this evidence.',
  'When candidates differ, use a product candidate with grounded business facts and ignore loader/access/non-product candidates. If none is a product, return the most accurate non-product kind.',
  'For EXTRACTIVE fields (name, tagline, competitor_names) do NOT invent values: copy them VERBATIM in the language used on the page, or use empty string "" or [] when the copy does not support a value.',
  'Language contract: write DERIVED fields (one_liner, description, icp, value_prop, features, pain_terms.term, and primary_search_evidence.value) in English, whatever the language of the site. Derived values must still follow only from facts stated on the page: do NOT invent values, and return empty string "" or [] when the copy does not support a value. Citations and all other VERBATIM evidence always stay exactly as written on the page and must never be translated.',
  'Step-3 fact quality: one_liner (product), icp (audience), every pain_terms.term (problem), and value_prop (result) must be complete, coherent sentences written in your own words. Paraphrase the supported meaning; never paste navigation fragments, marketing slogans, or any contiguous 8-word chain from the website. Write all four facts in English.',
  'primary_search_evidence: select ONE primary commercial offer from the site, then the ONE ICP and ONE concrete customer problem for that same offer. Choose the offer emphasized by the headline, value proposition, calls to action, and repeated detail. Keep secondary services out of this primary framing. For offer, icp, and problem return {"value":"concise grounded statement","citation":"VERBATIM source fragment"}. Every citation must support its value. Omit primary_search_evidence for loader, access_wall, or non_product content instead of inventing a business.',
  `category: ALWAYS choose the SINGLE closest-fit from this exact list: ${CATEGORY_OPTIONS.join(', ')}. Return exactly one of these strings - NEVER empty. Pick the nearest even when none is a perfect match.`,
  'pain_terms: 3 to 8 short search phrases a frustrated user in this category would type, DERIVED from the problems THIS site claims to solve (mix the category with the pain/intent, e.g. "cms too slow", "design to code"). For EACH pain include a "citation": a VERBATIM fragment copied word-for-word from the markdown above that the pain follows from. Only include a pain you can cite from the page; do not invent a citation. Shape: {"term":"cms too slow","citation":"...exact words from the page..."}.',
  'competitor_names: only real, named alternative products you can infer from the copy as rivals in this category. Real product names only; fewer is better when unsure. [] if none.',
  'brand_voice: infer the brand voice from HOW the site copy reads - tone (2 to 5 adjectives), words (real signature words/phrases pulled from the copy), avoid (registers that would clash). Ground it in the actual copy; do not invent a persona. Empty tone / [] arrays if the copy is too thin.',
  'brand_voice.public_copy_languages: report only languages actually used in public site copy, using en, ru, other, or unknown. Include both en and ru only when real natural-language copy exists in both. Brand names, URLs, acronyms, product tokens, personal names, and alphabet alone are not language evidence. Use other for affirmative natural-language copy outside en/ru, and unknown when copy is too thin to identify.',
  'brand_voice.outreach_languages: languages the founder can use for replies or customer outreach. This is NOT the same as public_copy_languages. Include a language only when one VERBATIM citation explicitly names the language and customer communication, support, community, replies, or outreach in that language. For each item return {"language":"en|ru|other|unknown","citation":"VERBATIM source fragment"}. Return [] when willingness is not grounded; supported public_copy_languages may supply search, while unsupported or unknown copy leaves the stored outreach fact absent.',
  'brand_voice.service_regions: explicit markets or service areas where the product is available. For each item return {"region":"normalized place label","citation":"VERBATIM source fragment"}. The citation must state that the product serves, operates in, delivers to, or is available in that region; an office, headquarters, founding location, domain, currency, phone code, or language is not service-region evidence. Return [] without explicit service-area proof.',
  'testimonial_candidates: extract up to 8 customer testimonials or case-result statements ABOUT this product. quote must be a VERBATIM third-party statement from the markdown. source_page must be the nearest preceding === SOURCE PAGE URL === marker. Never treat these as founder first-person facts and return [] when attribution or grounding is ambiguous.',
].join('\n');

/** Map extraction facts DOWN to the stored ProductProfile: citations are dropped, normalized values
 *  remain in the existing JSONB, and the real productProfileSchema guarantees the persisted shape. */
function toProductProfile(
  ext: ProfileExtraction,
  validatedPains: string[],
  searchLanguages: Array<'en' | 'ru' | 'other' | 'unknown'>,
  markdown: string,
  serviceRegions: string[],
  primarySearchEvidence: ProductProfile['primary_search_evidence'],
  removedFields: readonly Step3FactField[],
): ProductProfile {
  const prose = markdown.replace(/https?:\/\/\S+/g, ' ').replace(/\]\([^)]*\)/g, '] ');
  const siteLanguageOrder = detectScript(prose, 'ru').characters.length >
      detectScript(prose, 'en').characters.length
    ? (['ru', 'en'] as const)
    : (['en', 'ru'] as const);
  const supportedSearchLanguages = siteLanguageOrder.filter((language) =>
    searchLanguages.includes(language),
  );
  const profileFields = Object.fromEntries(
    Object.entries(ext).filter(([key]) => key !== 'primary_search_evidence' && key !== 'testimonial_candidates'),
  );
  const brandVoice = Object.fromEntries(
    Object.entries(ext.brand_voice).filter(
      ([key]) => key !== 'outreach_languages' && key !== 'service_regions',
    ),
  );
  return productProfileSchema.parse({
    ...profileFields,
    ...(removedFields.includes('one_liner') ? { tagline: '' } : {}),
    ...(removedFields.includes('value_prop') ? { description: '' } : {}),
    brand_voice: {
      ...brandVoice,
      ...(supportedSearchLanguages.length > 0
        ? { outreach_languages: supportedSearchLanguages }
        : {}),
      ...(serviceRegions.length > 0 ? { service_regions: serviceRegions } : {}),
    },
    ...(primarySearchEvidence ? { primary_search_evidence: primarySearchEvidence } : {}),
    pain_terms: validatedPains,
    category: ext.category,
    niche_slugs: nicheSlugsForCategory(ext.category),
  });
}



export async function extractProfile(
  markdown: string,
  ctx?: ProfileExtractionContext,
): Promise<{
  profile: ProductProfile;
  model: string;
  usable: boolean;
  outcome: ProfileExtractionOutcome;
  contentKind: ProfileContentKind;
  testimonialCandidates: Array<{ quote: string; sourcePage: string }>;
}> {
  const prompt = `${PROFILE_SYSTEM_PROMPT}\n\nWebsite markdown:\n\n${markdown}`;

  

  let gateReasonForRung: { rung: number; reason: string | null } | null = null;

  const { object: ext, modelId } = await generateObjectWithLadderVerbose({
    schema: profileExtractionSchema,
    prompt,
    maxOutputTokens: PROFILE_MAX_TOKENS,
    ladder: PARSE_LADDER,
    spend: { feature: 'project_profile', userId: null, workspaceId: ctx?.workspaceId ?? null },
     
    // page/pain content), plus the accept/reject decision that drives escalation.
    accept: (candidate, attempt) => {
      const normalized = normalizeStep3Facts(candidate, markdown);
      const grade = gradeExtraction(normalized.extraction, markdown);
      const accepted = grade.accepted && normalized.removedFields.length === 0;
      const retryReason = grade.retryReason ?? (
        normalized.removedFields.length > 0 ? 'facts_not_normalized' : null
      );
      gateReasonForRung = { rung: attempt.rung, reason: retryReason };
      ctx?.onRung?.({
        rung: attempt.rung,
        model: attempt.modelId,
        durationMs: attempt.durationMs,
        outcome: accepted ? 'accepted' : 'rejected',
        reason: retryReason,
        painsRaw: grade.painsRaw,
        painsCited: grade.painsCitedOk,
      });
      logEvent('profile-extract', 'rung', {
        rung: attempt.rung,
        model: attempt.modelId,
        duration_ms: Math.round(attempt.durationMs),
        empty_fields: grade.emptyFields,
        facts_removed: normalized.removedFields,
        pains_raw: grade.painsRaw,
        pains_cited_ok: grade.painsCitedOk,
        pains_dropped_no_citation: grade.painsDroppedNoCitation,
        primary_evidence_grounded: grade.primarySearchEvidenceGrounded,
        search_language_source: grade.searchLanguageSource,
        content_kind: grade.contentKind,
        content_kind_evidence_grounded: grade.contentKindEvidenceGrounded,
        retry_reason: retryReason,
      });
      return accepted;
    },
    onRungAttempt: (a) => {
      ctx?.onRungAttempt?.(a);
       
      // most expensive LLM call in the product (22.5s of a 53s parse) and until now the only one that
      // wrote nothing, so its failure rate could not be answered in SQL at all.
      const staged = gateReasonForRung;
      recordParseRung(a, {
        workspaceId: ctx?.workspaceId ?? null,
        operation: 'profile',
        gateReason: staged && staged.rung === a.rung ? staged.reason : null,
      });
       
      // rung shows on the record; PARSED rungs are logged by `accept` above (avoid a double line).
      if (a.errorName === null) return;
      ctx?.onRung?.({
        rung: a.rung,
        model: a.modelId,
        durationMs: a.durationMs,
        outcome: 'error',
        reason: a.errorName,
        painsRaw: 0,
        painsCited: 0,
      });
      logEvent('profile-extract', 'rung', {
        rung: a.rung,
        model: a.modelId,
        duration_ms: Math.round(a.durationMs),
        retry_reason: a.errorName,
      });
    },
  });

  const normalized = normalizeStep3Facts(ext, markdown);
  const grade = gradeExtraction(normalized.extraction, markdown);
  const profile = toProductProfile(
    normalized.extraction,
    grade.pains,
    grade.searchLanguages,
    markdown,
    grade.serviceRegions,
    grade.primarySearchEvidence,
    normalized.removedFields,
  );
   
  // step-3 style normalization clears copied tagline/description fallbacks. Re-project with an empty
  // removal set solely to undo that fallback clearing for this admission check; `profile` remains the
  // cleared object returned to persistence. Therefore `usable: true` no longer promises that the
  // persisted profile itself passes `assessProfileReadiness` after normalization.
  const readinessProfile = normalized.removedFields.length > 0
    ? toProductProfile(
        normalized.extraction,
        grade.pains,
        grade.searchLanguages,
        markdown,
        grade.serviceRegions,
        grade.primarySearchEvidence,
        [],
      )
    : profile;
  const usable =
    grade.contentKind === 'product' &&
    (grade.contentKindEvidenceGrounded || grade.painsCitedOk >= MIN_CITED_PAINS) &&
    assessProfileReadiness(readinessProfile).ready;
  const outcome: ProfileExtractionOutcome = grade.accepted && normalized.removedFields.length === 0
    ? 'accepted'
    : PROFILE_QUALITY_REJECTED;
  if (outcome === PROFILE_QUALITY_REJECTED) {
    logEvent('profile-extract', PROFILE_QUALITY_REJECTED, {
      category: PROFILE_QUALITY_REJECTED,
    });
  }
  const normalizedMarkdown = markdown.toLowerCase().replace(/\s+/g, ' ');
  const allowedSourcePages = new Set(ctx?.sourcePages ?? []);
  const testimonialCandidates = (ext.testimonial_candidates ?? [])
    .filter((candidate) => {
      if (!normalizedMarkdown.includes(candidate.quote.toLowerCase().replace(/\s+/g, ' '))) return false;
      if (!allowedSourcePages.has(candidate.source_page)) return false;
      try { new URL(candidate.source_page); return true; } catch { return false; }
    })
    .map((candidate) => ({ quote: candidate.quote, sourcePage: candidate.source_page }));
  return { profile, model: modelId, usable, outcome, contentKind: grade.contentKind, testimonialCandidates };
}
