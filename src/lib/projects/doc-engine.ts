


import 'server-only';
import { detectScript } from '@/lib/text/detect-script';
import {
  generateTextWithLadder,
  PARSE_LADDER,
  type RungAttempt,
} from '@/lib/adapt/generate-with-ladder';
import { recordParseRung } from '@/lib/metrics/parse-call-metrics';
import { logEvent } from '@/lib/log';
import { stripAiTypography } from '@/lib/text/strip-typography';
import type { DocKind } from '@/lib/entitlements';
import type { ProductProfile } from './project-body-schema';
import type { CompetitorRelationship } from '@/lib/services/competitors';
import type { XPost } from '@/lib/x-gateway/types';

// ─── shared instruction fragments ────────────────────────────────────────────

export const STYLE_RULES = `Style rules (hard):
- Do NOT use em-dash or en-dash characters. Use a comma, a period, parentheses, a colon, or a hyphen "-" instead.
- Markdown only. Start with an H1 title. Be concise and skimmable. No filler, no preamble like "Here is".
- Plain professional prose. Do not invent statistics or facts.`;

export type DocLanguageGateOutcome = 'clean' | 'repaired' | 'language_mismatch';
export const CUSTOMER_THEMES_MARKER = '<!-- customer-themes -->';

/**
 * Exact English output literals mandated by the existing document prompts. These
 * are structural/fallback contracts, not evidence that the surrounding authored
 * prose used the wrong language. Keep the validator exemption and prompt wording
 * on this one source of truth.
 */
const DOC_PROMPT_LITERALS = {
  productTitle: 'Product Information',
  productOverviewHeading: '## Product Overview',
  positioningHeading: '## Positioning',
  targetAudienceHeading: '## Target Audience',
  differentiationHeading: '## Differentiation',
  pricingHeading: '## Pricing',
  pricingUnavailable: 'Pricing not published on the site.',
  customerResearchTitle: 'Customer Research',
  painPointsHeading: '## Pain Points',
  jobsHeading: '## Jobs to be Done and Switching Dynamics',
  customerLanguageHeading: '## Customer Language (verbatim)',
  noXSignal: 'no X signal found',
  notFoundOnSite: 'not found on site',
  competitorPricingUnavailable: 'not published in scraped content',
  brandVoiceTitle: 'Brand Voice Guide',
  toneHeading: '## Tone',
  vocabularyDoHeading: '## Vocabulary: Do',
  vocabularyDontHeading: "## Vocabulary: Don't",
  sentencePatternsHeading: '## Sentence Patterns',
  exampleRewritesHeading: '## Example Rewrites',
  genericLabel: 'Generic:',
  inVoiceLabel: 'In voice:',
  assumptionLabel: 'Assumption:',
  noNamedCompetitors: 'no named competitors',
  marketingTitle: '# Marketing Strategy',
  variantLightHeading: '## Variant A - Light: 3 to 5 Moves',
  variantFullHeading: '## Variant B - Full: AARRR Plan',
  acquisitionHeading: '### Acquisition',
  activationHeading: '### Activation',
  retentionHeading: '### Retention',
  referralHeading: '### Referral',
  revenueHeading: '### Revenue',
  sketchHeading: '### 30-60-90 Sketch',
  overviewHeading: '## Overview',
  featuresHeading: '## Features',
  resourcesHeading: '## Resources / Links',
  competitorTitle: '# Competitor Analysis',
  atAGlancePoint: '- At a Glance (one line)',
  positioningPoint: '- Positioning',
  pricingPoint: '- Pricing',
  strengthsPoint: '- Strengths',
  weaknessesPoint: '- Weaknesses',
  implicationsPoint: '- Implications for our product',
  comparisonSummaryHeading: '## Comparison Summary',
} as const;

const PROMPT_MANDATED_AUTHORED_SURFACES = Object.values(DOC_PROMPT_LITERALS).flatMap(
  (literal) => {
    const visible = literal
      .replace(/^(?:#{1,6}|[-*+])\s+/, '')
      .replace(/:$/, '');
    const label = visible.includes(':') ? visible.slice(0, visible.indexOf(':')) : visible;
    return [literal, visible, label];
  },
).filter((literal, index, literals) => literals.indexOf(literal) === index);

/**
 * Output-language directive. Every document is written in English (founder decision, 2026-10-14): the model writes
 * English on every surface. Verbatim quotes keep their original language.
 */
export function outputLanguageDirective(): string {
  return 'Output language (hard): write all model-authored prose in English. Do not let English prompt instructions, X posts, competitor pages, or profile.brand_voice.outreach_languages override it. Verbatim quotes must stay in their original language and may have a short parenthetical translation.';
}

export const FAITHFULNESS_GATE = `FAITHFULNESS GATE (most important rule):
- Verbatim customer quotes, testimonials, proof points, metrics, and voice-of-customer lines may ONLY come from a line that literally appears in the scraped site content provided below.
- If you have no real source for a quote, metric, or proof point, write exactly "${DOC_PROMPT_LITERALS.notFoundOnSite}" instead. Do NOT fabricate, paraphrase-into-a-quote, or invent any testimonial, number, or customer statement. A single invented quote or metric makes the whole document a failure.`;



export const FAITHFULNESS_GATE_WITH_X = `FAITHFULNESS GATE (most important rule):
- Verbatim customer quotes, testimonials, proof points, metrics, and voice-of-customer lines may ONLY come from (a) a line that literally appears in the scraped site content provided below, or (b) a real X post provided below.
- A quote taken from an X post MUST be reproduced verbatim and attributed with the exact @handle AND the post link shown for it. Site quotes and X quotes are the only allowed verbatim sources.
- If you have no real source for a quote, metric, or proof point, write exactly "${DOC_PROMPT_LITERALS.noXSignal}" (or "${DOC_PROMPT_LITERALS.notFoundOnSite}") instead. Do NOT fabricate, paraphrase-into-a-quote, or invent any testimonial, number, handle, link, or customer statement. A single invented quote, handle, or metric makes the whole document a failure.`;

/** The de-dup instruction every spoke leads with (domain = this doc's one job). */
export function dedupPrefix(docDomain: string): string {
  return `This is the project foundation; the reader already has it. Produce ONLY ${docDomain} in depth. Do NOT restate the foundation, reference it and go deeper. Repeating foundation facts is a failure.`;
}

/** Compact the profile into a readable context block (keeps prompts tight). */
export function profileBlock(profile: ProductProfile): string {
  const p = profile;
  const feats = (p.features || []).map((f) => `  - ${f.title}: ${f.desc || ''}`).join('\n');
  const pricing = (p.pricing || [])
    .map(
      (t) =>
        `  - ${t.tier}: ${t.price}${t.is_free ? ' (free)' : ''}${t.highlights && t.highlights.length ? ' [' + t.highlights.join('; ') + ']' : ''}`,
    )
    .join('\n');
  const bv = p.brand_voice;
  return `PROFILE (structured facts extracted from the site):
- name: ${p.name || ''}
- tagline: ${p.tagline || ''}
- one_liner: ${p.one_liner || ''}
- description: ${p.description || ''}
- category: ${p.category || ''}
- ICP: ${p.icp || ''}
- value_prop: ${p.value_prop || ''}
- features:
${feats || '  - (none extracted)'}
- pricing:
${pricing || '  - (none on site)'}
- brand_voice.tone: ${bv.tone || ''}
- brand_voice.words: ${(bv.words || []).join(', ')}
- brand_voice.avoid: ${(bv.avoid || []).join(', ')}
- socials: ${JSON.stringify(p.socials || {})}
- best-guess competitors: ${(p.competitor_names || []).join(', ')}
- key pain terms: ${(p.pain_terms || []).join(', ')}`;
}

/** Render the FOUNDATION doc text as the context every spoke references. */
export function foundationBlock(foundationMd: string): string {
  return `PROJECT FOUNDATION (product_information - the reader already has this):
"""
${foundationMd}
"""`;
}

/** Render scraped site content (already trimmed) for grounding. */
export function siteBlock(siteMarkdown: string): string {
  return `SCRAPED SITE CONTENT (the only allowed source for site facts and verbatim site lines):
"""
${siteMarkdown}
"""`;
}



export function xPostsBlock(posts: XPost[]): string {
  if (!posts || posts.length === 0) {
    return `REAL X POSTS: none collected. Treat the X signal as absent and write "${DOC_PROMPT_LITERALS.noXSignal}" wherever an X quote would go.`;
  }
  const lines = posts
    .map((p, i) => {
      const link = p.url ?? '(no link)';
      const likes = p.metrics?.like_count ?? 0;
      const text = p.text.replace(/\s+/g, ' ').trim();
      return `[${i + 1}] ${p.author} (likes ${likes}) ${link}: ${text}`;
    })
    .join('\n');
  return `REAL X POSTS (the only allowed source for X quotes; quote text verbatim and attribute BOTH the exact @handle and the post link shown):
"""
${lines}
"""`;
}

// ─── foundation context (the SHARED hub passed to every spoke) ────────────────

export interface FoundationContext {
  profile: ProductProfile;
  foundationMd: string;
  /** Pre-rendered context block every spoke embeds: profile facts + foundation doc. */
  block: string;
}

/**
 * Bundle the profile facts and the foundation doc into the single context block
 * every spoke embeds. This is the de-dup mechanism's anchor: the spoke is told
 * the reader already has this, so it must go deeper instead of restating it.
 */
export function foundationContext(profile: ProductProfile, foundationMd: string): FoundationContext {
  return {
    profile,
    foundationMd,
    block: `${profileBlock(profile)}\n\n${foundationBlock(foundationMd)}`,
  };
}

// ─── doc prompt shape + the shared generation helper ──────────────────────────

export interface DocPrompt {
  kind: DocKind;
  system: string;
  user: string;
  maxOutputTokens: number;
  temperature: number;
  /** Exact known product/feature/competitor names exempt from script validation. */
  allowedIdentifiers?: readonly string[];
  

  workspaceId?: string | null;
  

  spendWorkspaceId?: string | null;
  /** Read-only harness seam for the same real ladder attempt. */
  onRungAttempt?: (attempt: RungAttempt) => void;
  /** Terminal outcome of the supported-language gate, for orchestration and proof harnesses. */
  onLanguageGate?: (outcome: DocLanguageGateOutcome) => void;
}

function docIdentifierFields(
  profile: ProductProfile,
  additionalIdentifiers: readonly string[] = [],
): Pick<DocPrompt, 'allowedIdentifiers'> {
  const pricingTiers = profile.pricing.map((tier) => tier.tier);
  const featureTitles = profile.features.map((feature) => feature.title);
  const profileCompetitors = profile.competitor_names;
  const allowedIdentifiers = [
    profile.name,
    // Reserve capacity for every identifier category before filling unused room.
    ...pricingTiers.slice(0, 16),
    ...additionalIdentifiers.slice(0, 16),
    ...featureTitles.slice(0, 16),
    ...profileCompetitors.slice(0, 15),
    ...pricingTiers.slice(16),
    ...additionalIdentifiers.slice(16),
    ...featureTitles.slice(16),
    ...profileCompetitors.slice(15),
  ]
    .map((identifier) => identifier.trim())
    .filter(
      (identifier) =>
        identifier.length > 0 &&
        identifier.length <= 120 &&
        !/[\r\n]/u.test(identifier),
    )
    .filter((identifier, index, identifiers) => identifiers.indexOf(identifier) === index)
    .slice(0, 64);

  return allowedIdentifiers.length > 0 ? { allowedIdentifiers } : {};
}

// Hard gate: no em-dash (U+2014) / en-dash (U+2013) anywhere in generated text.
// The codepoints are written as \u escapes so this source file itself stays ASCII.
const EM_EN_DASH = /[\u2014\u2013]/;
 
// assertNoDashes stays the document-specific post-strip invariant.
export { stripAiTypography };
export function assertNoDashes(s: string): void {
  if (EM_EN_DASH.test(s)) throw new Error('em/en dash leaked into generated doc after strip');
}

const MIN_AUTHORED_SCRIPT_LETTERS = 20;
const MIN_TARGET_TOKENS_WITH_FOREIGN_TEXT = 3;
const MAX_FOREIGN_LETTER_RATIO = 0.5;
const MAX_LABEL_FOREIGN_LETTER_RATIO = 0.6;
const SCRIPT_TOKEN = /@?[\p{L}\p{N}]+(?:[._+#/][\p{L}\p{N}]+)*/gu;
const TECHNICAL_IDENTIFIERS = new Set([
  'A',
  'B',
  'X',
  'AI',
  'API',
  'AARRR',
  'B2B',
  'B2C',
  'CMS',
  'CRM',
  'CSS',
  'GraphQL',
  'HTML',
  'HTTP',
  'HTTPS',
  'ICP',
  'JSON',
  'LLM',
  'LLMs',
  'MCP',
  'ML',
  'REST',
  'SaaS',
  'SDK',
  'SEO',
  'SQL',
  'UI',
  'URL',
  'URLs',
  'UX',
]);
const CUSTOMER_THEMES_MARKER_LINE = new RegExp(
  `^${escapeRegExp(CUSTOMER_THEMES_MARKER)}\\r?$`,
  'gm',
);
const CUSTOMER_THEMES_MARKED_H2 = new RegExp(
  `^${escapeRegExp(CUSTOMER_THEMES_MARKER)}\\r?\\n##[ \\t]+[^\\r\\n]+[ \\t]*\\r?$`,
  'm',
);

function authoredTextForLanguageCheck(markdown: string): string {
  return markdown
    // Exact structural marker, language-neutral and separately anchored by extractThemesHint.
    .replace(CUSTOMER_THEMES_MARKER_LINE, ' ')
    // Inline verbatim spans may stay in the source language.
    .replace(/"(?:\\.|[^"\\\r\n])*"/g, ' ')
    .replace(/\u00ab[^\u00bb\r\n]*\u00bb/g, ' ')
    // Link labels remain authored text, but destinations and raw URLs do not.
    .replace(/\]\(\s*(?:<[^>\r\n]*>|[^)\r\n]*)\)/g, ']')
    .replace(/<(?:https?:\/\/|mailto:)[^>\r\n]+>/gi, ' ')
    .replace(/\b(?:https?:\/\/|www\.)[^\s<>"')\]]+/gi, ' ');
}

function isControlledTechnicalToken(token: string): boolean {
  return (
    token.startsWith('@') ||
    /[._+#/]/u.test(token) ||
    /\p{N}/u.test(token) ||
    TECHNICAL_IDENTIFIERS.has(token)
  );
}

function escapeRegExp(identifier: string): string {
  return identifier.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function allowedIdentifierMatcher(
  allowedIdentifiers: readonly string[],
  trustedIdentifiers: readonly string[] = [],
): RegExp | undefined {
  const boundedIdentifiers = allowedIdentifiers
    .map((identifier) => identifier.trim())
    .filter(
      (identifier) =>
        identifier.length > 0 &&
        identifier.length <= 120 &&
        !/[\r\n]/u.test(identifier),
    )
    .filter((identifier, index, identifiers) => identifiers.indexOf(identifier) === index)
    .slice(0, 64);
  const alternatives = [...boundedIdentifiers, ...trustedIdentifiers]
    .filter((identifier, index, identifiers) => identifiers.indexOf(identifier) === index)
    .sort((a, b) => b.length - a.length)
    .map(escapeRegExp);
  if (alternatives.length === 0) return undefined;

  return new RegExp(
    `(^|[^\\p{L}\\p{N}_])(?:${alternatives.join('|')})(?=$|[^\\p{L}\\p{N}_])`,
    'gu',
  );
}

function withoutAllowedIdentifiers(
  text: string,
  matcher: RegExp | undefined,
): string {
  if (!matcher) return text;
  return text.replace(matcher, (_match, prefix: string) => prefix);
}

interface LanguageUnitStats {
  targetTokens: number;
  foreignTokens: number;
  targetLetters: number;
  foreignLetters: number;
}

function languageUnitStats(
  text: string,
  identifierMatcher: RegExp | undefined,
): LanguageUnitStats {
  const stats: LanguageUnitStats = {
    targetTokens: 0,
    foreignTokens: 0,
    targetLetters: 0,
    foreignLetters: 0,
  };

  const authoredText = withoutAllowedIdentifiers(text, identifierMatcher);
  for (const token of authoredText.match(SCRIPT_TOKEN) ?? []) {
    if (isControlledTechnicalToken(token)) continue;
    const latinLetters = detectScript(token, 'en').characters.length;
    const cyrillicLetters = detectScript(token, 'ru').characters.length;
    const targetLetters = latinLetters;
    const foreignLetters = cyrillicLetters;

    if (targetLetters > 0) stats.targetTokens += 1;
    if (foreignLetters > 0) stats.foreignTokens += 1;
    stats.targetLetters += targetLetters;
    stats.foreignLetters += foreignLetters;
  }

  return stats;
}

interface AuthoredLanguageUnit {
  text: string;
  kind: 'content' | 'label';
}

function isSingleTokenLinkTitle(label: string): boolean {
  return /^\[[\p{L}\p{N}._+#/@-]+\]$/u.test(label.trim());
}

function authoredLanguageUnits(authoredText: string): AuthoredLanguageUnit[] {
  return authoredText
    .split(/\r?\n/)
    .flatMap((line) => {
      const visible = line
        .trim()
        .replace(/^(?:#{1,6}|>|[-*+]|\d+[.)])\s*/, '')
        .trim();
      if (!visible) return [];

      const cells = visible.includes('|')
        ? visible.split('|').map((cell) => cell.trim()).filter(Boolean)
        : [visible];

      return cells.flatMap((cell) => {
        const labelEnd = cell.indexOf(':');
        if (labelEnd <= 0 || labelEnd > 80) return [{ text: cell, kind: 'content' }];
        const label = cell.slice(0, labelEnd);
        const contentUnit: AuthoredLanguageUnit = { text: cell, kind: 'content' };
        if (isSingleTokenLinkTitle(label)) return [contentUnit];
        return [{ text: label, kind: 'label' }, contentUnit];
      });
    });
}

function isValidAuthoredUnit(
  unit: AuthoredLanguageUnit,
  identifierMatcher: RegExp | undefined,
): boolean {
  const stats = languageUnitStats(unit.text, identifierMatcher);
  if (stats.foreignTokens === 0) return true;
  const scriptLetters = stats.targetLetters + stats.foreignLetters;
  const maxForeignLetterRatio =
    unit.kind === 'label'
      ? MAX_LABEL_FOREIGN_LETTER_RATIO
      : MAX_FOREIGN_LETTER_RATIO;
  return (
    (unit.kind === 'label' ||
      stats.targetTokens >= MIN_TARGET_TOKENS_WITH_FOREIGN_TEXT) &&
    scriptLetters > 0 &&
    stats.foreignLetters / scriptLetters <= maxForeignLetterRatio
  );
}

/**
 * Deterministic unit-level script validation for model-authored document text.
 * Actual source quote spans and URL destinations are excluded. Headings, labels,
 * list items, table cells, blockquote summaries, and prose lines remain separate
 * authored units so a correct-language body cannot hide a wrong-language surface.
 */
export function isAuthoredLanguage(
  markdown: string,
  allowedIdentifiers: readonly string[] = [],
): boolean {
  const authoredText = authoredTextForLanguageCheck(markdown);
  const identifierMatcher = allowedIdentifierMatcher(
    allowedIdentifiers,
    PROMPT_MANDATED_AUTHORED_SURFACES,
  );
  const documentStats = languageUnitStats(authoredText, identifierMatcher);
  if (documentStats.targetLetters < MIN_AUTHORED_SCRIPT_LETTERS) return false;

  return authoredLanguageUnits(authoredText).every((unit) =>
    isValidAuthoredUnit(unit, identifierMatcher),
  );
}

function languageRepairSuffix(): string {
  return `FINAL LANGUAGE REQUIREMENT: Write every model-authored title, heading, label, fallback phrase, and prose passage in English (code "en"). Preserve verbatim quotes in their original language.`;
}

/**
 * The single shared doc-gen helper (DRY: every kind goes through here). Runs the
 * prompt on the PARSE_LADDER, strips dashes, asserts none remain, returns the md.
 */
export async function generateDoc(prompt: DocPrompt): Promise<string> {
  const run = async (userPrompt: string, repair: boolean): Promise<string> => {
    const raw = await generateTextWithLadder({
      prompt: userPrompt,
      system: prompt.system,
      temperature: prompt.temperature,
      maxOutputTokens: prompt.maxOutputTokens,
      ladder: PARSE_LADDER,
      spend: { feature: 'doc_engine', userId: null, workspaceId: prompt.spendWorkspaceId ?? prompt.workspaceId ?? null },
      onRungAttempt: (a) => {
        prompt.onRungAttempt?.(a);
        recordParseRung(a, {
          workspaceId: prompt.workspaceId ?? null,
          operation: 'docs',
          repair,
        });
      },
    });
    const md = stripAiTypography(raw).trim();
    assertNoDashes(md);
    return md;
  };

  const emitGateOutcome = (
    outcome: DocLanguageGateOutcome | 'repair_started',
  ): void => {
    logEvent('parse', 'doc_language_gate', {
      kind: prompt.kind,
      outcome,
    });
    if (outcome !== 'repair_started') prompt.onLanguageGate?.(outcome);
  };

  const firstResult = await run(prompt.user, false);
  if (isAuthoredLanguage(firstResult, prompt.allowedIdentifiers)) {
    emitGateOutcome('clean');
    return firstResult;
  }

  emitGateOutcome('repair_started');
  const repairResult = await run(
    `${prompt.user}\n\n${languageRepairSuffix()}`,
    true,
  );
  if (isAuthoredLanguage(repairResult, prompt.allowedIdentifiers)) {
    emitGateOutcome('repaired');
    return repairResult;
  }

  emitGateOutcome('language_mismatch');
  return repairResult;
}

// ─── Doc 1: product_information (FOUNDATION, free, site-only) ──────────────────

export function productInformationPrompt(args: {
  profile: ProductProfile;
  siteMarkdown: string;
}): DocPrompt {
  const { profile, siteMarkdown } = args;
  const system = `You are a product marketing writer. You produce the lean canonical FOUNDATION document for a product: the shared facts every other document will reference. Keep it tight - this is the short canonical version, not an exhaustive page.
${STYLE_RULES}
${outputLanguageDirective()}`;
  const user = `Write the FOUNDATION document "${DOC_PROMPT_LITERALS.productTitle}" for the product below. This is the shared context other docs will build on, so keep it lean and factual (no marketing fluff, no deep dives - those belong in the spoke docs).

Sections (use these H2s, in order):
${DOC_PROMPT_LITERALS.productOverviewHeading}
${DOC_PROMPT_LITERALS.positioningHeading}
(one-liner + category, one or two sentences)
${DOC_PROMPT_LITERALS.targetAudienceHeading}
(the ICP, concise)
${DOC_PROMPT_LITERALS.differentiationHeading}
(3 to 5 bullets, each a distinct angle of why it is different - from the site, not invented)
${DOC_PROMPT_LITERALS.pricingHeading}
(only if pricing appears on the site; otherwise write "${DOC_PROMPT_LITERALS.pricingUnavailable}")

Keep the whole doc tight. Do not invent facts. Ground everything in the profile and site content.

${profileBlock(profile)}

${siteBlock(siteMarkdown)}`;
  return {
    kind: 'product_information',
    system,
    user,
    maxOutputTokens: 1500,
    temperature: 0.2,
    ...docIdentifierFields(profile),
  };
}

// ─── Doc 2: customer_research (SPOKE, free, site + X) ──────────────────────────
 
// @handle + post link; no/thin X signal -> "no X signal found", never fabricated.
// Stays FREE (founder decision 2026-06-26).

export function customerResearchPrompt(args: {
  ctx: FoundationContext;
  siteMarkdown: string;
  /** Real X posts (already cost-guarded upstream). Empty/omitted = site-only. */
  xPosts?: XPost[];
}): DocPrompt {
  const { ctx, siteMarkdown, xPosts = [] } = args;
  const themesSectionContract = `Use this exact marker and themes H2 pair; do not substitute a synonym:
${CUSTOMER_THEMES_MARKER}
## Top Themes`;
  const system = `You are a customer research analyst. You synthesize voice-of-customer evidence into a research brief. You are rigorous about sourcing: every quote is real (from the site or a provided X post) or marked as not found.
${STYLE_RULES}
${outputLanguageDirective()}

${FAITHFULNESS_GATE_WITH_X}`;
  const user = `${dedupPrefix('customer research (pains, jobs-to-be-done, real customer language from the site and X, top themes)')}

Write "${DOC_PROMPT_LITERALS.customerResearchTitle}" with these H2 sections:
${DOC_PROMPT_LITERALS.painPointsHeading}
(the problems this product addresses - frame the site's stated pains briefly, then add REAL pains voiced in the X posts below, each attributed to its @handle)
${DOC_PROMPT_LITERALS.jobsHeading}
(what users are hiring this category to do; what triggers a switch, grounded in the site copy and any X signal)
${DOC_PROMPT_LITERALS.customerLanguageHeading}
(direct quotes ONLY from a line that literally appears in the scraped site content OR from a real X post below. Quote each verbatim; for an X quote include its @handle and post link exactly as shown. If there is no usable customer language, write "${DOC_PROMPT_LITERALS.noXSignal}".)
${themesSectionContract}
(rank 3 to 5 recurring themes by prominence across the site and X evidence; if the evidence is thin, say so and rank what little exists)

Do NOT restate the product overview, positioning, or pricing - the reader already has the foundation. Focus on the customer.

${ctx.block}

${siteBlock(siteMarkdown)}

${xPostsBlock(xPosts)}`;
  return {
    kind: 'customer_research',
    system,
    user,
    maxOutputTokens: 2200,
    temperature: 0.3,
    ...docIdentifierFields(ctx.profile),
  };
}

// ─── Doc 3: brand_voice (SPOKE, paid, site-only) ──────────────────────────────
//
 
// its own website, derived at PARSE time from the crawled site markdown + the
// project_profiles.brand_voice field. It is a documentation artifact.
// Do NOT confuse it with the composer's AUTHOR tone ("authorTone") in src/lib/tone/*,
// which is the paid, per-user tone-detect of how the USER writes (tone_profiles table)
// and shapes generated posts. Two separate systems, zero code overlap; same English word.
export function brandVoicePrompt(args: { ctx: FoundationContext; siteMarkdown: string }): DocPrompt {
  const { ctx, siteMarkdown } = args;
  const system = `You are a brand voice and copy-editing specialist. You produce an actionable voice guide grounded in how the brand actually writes on its site.
${STYLE_RULES}
${outputLanguageDirective()}

${FAITHFULNESS_GATE}`;
  const user = `${dedupPrefix('a deep brand voice guide')}

The foundation already states the tone and a few brand words. Go DEEPER. Write "${DOC_PROMPT_LITERALS.brandVoiceTitle}" with these H2 sections:
${DOC_PROMPT_LITERALS.toneHeading}
(the personality in 2 to 4 dimensions, each with a one-line description, derived from the site copy)
${DOC_PROMPT_LITERALS.vocabularyDoHeading}
(words/phrases the brand uses - pull real examples from the site copy)
${DOC_PROMPT_LITERALS.vocabularyDontHeading}
(words/registers to avoid given this voice; reasoned, not invented data)
${DOC_PROMPT_LITERALS.sentencePatternsHeading}
(structural habits: length, rhythm, person, punctuation - cite a couple of real lines from the site as illustrations)
${DOC_PROMPT_LITERALS.exampleRewritesHeading}
(take 2 to 3 generic sample sentences and rewrite each in this brand's voice; label "${DOC_PROMPT_LITERALS.genericLabel}" and "${DOC_PROMPT_LITERALS.inVoiceLabel}". These are illustrative rewrites you craft to demonstrate the voice, NOT customer quotes - the faithfulness gate still bars inventing any real customer quote, testimonial, or metric.)

Use real lines from the site as evidence where you can. Do NOT restate the product positioning or features; this is purely about HOW the brand speaks.

${ctx.block}

${siteBlock(siteMarkdown)}`;
  return {
    kind: 'brand_voice',
    system,
    user,
    maxOutputTokens: 1800,
    temperature: 0.4,
    ...docIdentifierFields(ctx.profile),
  };
}

// ─── Doc 4: marketing_strategy (SPOKE, free, foundation + customer themes) ─────

export function marketingStrategyPrompt(args: {
  ctx: FoundationContext;
  competitorNames: string[];
  customerThemesHint?: string;
}): DocPrompt {
  const { ctx, competitorNames, customerThemesHint } = args;
  const compNames = (competitorNames || []).filter(Boolean).join(', ');
  const system = `You are a growth marketing strategist. You produce concrete, prioritized go-to-market plans grounded in the real product, audience, and competitors. You may RECOMMEND and synthesize, but you flag assumptions explicitly and never present an assumption as a fact about the product.
${STYLE_RULES}
${outputLanguageDirective()}`;
  const user = `${dedupPrefix('a marketing strategy / go-to-market plan')}

Produce TWO clearly separated variants in one document so they can be compared:

${DOC_PROMPT_LITERALS.marketingTitle}

${DOC_PROMPT_LITERALS.variantLightHeading}
(a punchy shortlist of the highest-leverage go-to-market moves for this specific product and audience, each one line with the why)

${DOC_PROMPT_LITERALS.variantFullHeading}
Use these sub-headings:
${DOC_PROMPT_LITERALS.acquisitionHeading}
${DOC_PROMPT_LITERALS.activationHeading}
${DOC_PROMPT_LITERALS.retentionHeading}
${DOC_PROMPT_LITERALS.referralHeading}
${DOC_PROMPT_LITERALS.revenueHeading}
(for each: 2 to 4 concrete tactics tied to THIS product/audience/competitors, not generic advice)

${DOC_PROMPT_LITERALS.sketchHeading}
(a brief sequenced sketch: what to do in the first 30, 60, 90 days)

Ground the plan in the foundation (product + audience) and the best-guess competitive set (${compNames || DOC_PROMPT_LITERALS.noNamedCompetitors}). Reference them, do not restate them. Where you assume something not in the source, prefix the line with "${DOC_PROMPT_LITERALS.assumptionLabel}". Do not invent metrics.

${ctx.block}
${customerThemesHint ? `\nCUSTOMER THEME HINTS (from research, for grounding the plan):\n${customerThemesHint}\n` : ''}`;
  return {
    kind: 'marketing_strategy',
    system,
    user,
    maxOutputTokens: 2500,
    temperature: 0.45,
    ...docIdentifierFields(ctx.profile, competitorNames),
  };
}

// ─── Doc 5: llms_txt (SPOKE, paid, site-only) ─────────────────────────────────

export function llmsTxtPrompt(args: {
  ctx: FoundationContext;
  siteMarkdown: string;
  siteUrl: string;
}): DocPrompt {
  const { ctx, siteMarkdown, siteUrl } = args;
  const system = `You produce a standard llms.txt file: a concise, structured, link-rich Markdown document that helps AI systems understand and cite a product. You follow the llms.txt convention: an H1 with the product name, a one-line blockquote summary, an optional short intro, then H2 sections containing Markdown link lists where each link has a short description.
${STYLE_RULES}
${outputLanguageDirective()}

${FAITHFULNESS_GATE}`;
  const user = `${dedupPrefix('an llms.txt structured document for AI citability')}

Write an llms.txt for the product. Format exactly to the convention:
- Line 1: "# <Product Name>"
- Then a one-line summary as a Markdown blockquote ("> ...").
- Optional: one short paragraph of context.
- Then H2 sections. Recommended: ${DOC_PROMPT_LITERALS.overviewHeading}, ${DOC_PROMPT_LITERALS.featuresHeading}, ${DOC_PROMPT_LITERALS.pricingHeading} (if known), ${DOC_PROMPT_LITERALS.resourcesHeading}.
- Under link sections, use Markdown list items of the form "- [Title](URL): short description". Use real URLs only - the site's own URL (${siteUrl}) and any links that appear in the scraped content or profile socials. If you do not have a real URL for something, describe it without a fabricated link.

Keep descriptions concise. Do not invent URLs or facts. This doc may reference the foundation's facts compactly (llms.txt is meant to be a standalone summary), but keep it tight and link-oriented rather than prose-heavy.

${ctx.block}

${siteBlock(siteMarkdown)}`;
  return {
    kind: 'llms_txt',
    system,
    user,
    maxOutputTokens: 1400,
    temperature: 0.2,
    ...docIdentifierFields(ctx.profile),
  };
}

// ─── Doc 6: competitor_analysis (SPOKE, paid, competitor-site-grounded) ────────
 
// rival we scrape their real landing + /pricing page; the dossier's claims and
// prices may come ONLY from THAT rival's scraped pages. competitor_analysis is NOT
// X-grounded (founder decision: competitor claims from their site only).

/** The scraped material for one rival, handed to competitorAnalysisPrompt. */
export interface CompetitorDossierInput {
  name: string;
  host: string;
  /** Honest discovery relationship label; null is a migrated legacy/unclassified row. */
  relationship?: CompetitorRelationship | null;
  /** Grounding carried from discovery; competitor-site scrape remains the fact source below. */
  evidence?: string;
  /** Scraped landing markdown (already trimmed). '' when the scrape failed. */
  landingMarkdown: string;
  /** Scraped /pricing markdown (already trimmed). '' when none was retrieved. */
  pricingMarkdown: string;
}

export const COMPETITOR_TIER_LANGUAGE_RULE =
  'Preserve every exact foreign-language competitor tier name untranslated and wrap it in straight double quotes.';

/** The competitor-scoped faithfulness gate: each rival's facts only from THEIR pages. */
export const COMPETITOR_FAITHFULNESS_GATE = `FAITHFULNESS GATE (most important rule):
- A competitor's positioning, features, strengths, weaknesses, and prices may come ONLY from THAT competitor's scraped pages provided below (their landing and, if present, their /pricing page).
- Quote prices and tier names only from the scraped /pricing content for that competitor. If no /pricing content was retrieved for a competitor, write exactly "${DOC_PROMPT_LITERALS.competitorPricingUnavailable}" - do NOT guess or invent a price.
- ${COMPETITOR_TIER_LANGUAGE_RULE} These quoted tier names are verbatim source identifiers, not model-authored prose.
- Never invent a competitor fact, feature, number, or quote. A single invented competitor claim makes the whole document a failure.`;

function competitorBlock(competitors: CompetitorDossierInput[]): string {
  if (!competitors || competitors.length === 0) return '(no competitors discovered)';
  return competitors
    .map((c) => {
      const landing = c.landingMarkdown
        ? c.landingMarkdown
        : '(scrape failed / empty - profile only from what is known, do not invent)';
      const pricing = c.pricingMarkdown
        ? `  scraped /pricing page (the only allowed source for this competitor's prices):
  """
  ${c.pricingMarkdown}
  """`
        : `  scraped /pricing page: none retrieved (treat pricing as "${DOC_PROMPT_LITERALS.competitorPricingUnavailable}")`;
      const relationship = c.relationship === 'adjacent_workflow'
        ? 'adjacent_workflow (nearby workflow, not a switching alternative)'
        : c.relationship === 'direct_substitute'
          ? 'direct_substitute'
          : 'unclassified legacy competitor';
      return `### ${c.name || c.host} (${c.host})
  relationship class: ${relationship}
  discovery evidence: ${c.evidence || '(legacy row - no grounded class evidence)'}
  scraped landing content:
  """
  ${landing}
  """
${pricing}`;
    })
    .join('\n\n');
}

export function competitorAnalysisPrompt(args: {
  ctx: FoundationContext;
  competitors: CompetitorDossierInput[];
}): DocPrompt {
  const { ctx, competitors } = args;
  const system = `You are a competitive intelligence analyst. You profile competitors crisply and draw implications. You never invent a competitor fact, price, or quote that is not in the provided material.
${STYLE_RULES}
${outputLanguageDirective()}

${COMPETITOR_FAITHFULNESS_GATE}`;
  const user = `${dedupPrefix('competitor analysis (per-competitor dossiers + a comparison summary)')}

${DOC_PROMPT_LITERALS.competitorTitle}

For EACH competitor below, write an H2 with the competitor name and these sub-points:
${DOC_PROMPT_LITERALS.atAGlancePoint}
${DOC_PROMPT_LITERALS.positioningPoint}
${DOC_PROMPT_LITERALS.pricingPoint} (ONLY from that competitor's scraped /pricing content; quote real tier names/prices. ${COMPETITOR_TIER_LANGUAGE_RULE} If none was retrieved, write "${DOC_PROMPT_LITERALS.competitorPricingUnavailable}")
${DOC_PROMPT_LITERALS.strengthsPoint}
${DOC_PROMPT_LITERALS.weaknessesPoint}
${DOC_PROMPT_LITERALS.implicationsPoint} (how our product, per the foundation, should respond)

Then end with:
${DOC_PROMPT_LITERALS.comparisonSummaryHeading}
(one paragraph contrasting the whole set against our product's positioning from the foundation)

Do NOT restate our own product's overview or features beyond what the implications need. Focus on the competitors, grounded only in their scraped pages.

${ctx.block}

COMPETITORS:
${competitorBlock(competitors)}`;
  return {
    kind: 'competitor_analysis',
    system,
    user,
    maxOutputTokens: 4000,
    temperature: 0.3,
    ...docIdentifierFields(ctx.profile, competitors.map((competitor) => competitor.name)),
  };
}

// Honest stub written at PARSE time (the real dossier is generated on-pay, in the
// background). Early open before generation finishes surfaces a "generating" toaster,
// not this text; this is only the resting content until the first on-pay run lands.
export const COMPETITOR_ANALYSIS_PLACEHOLDER = `# Competitor Analysis

Your competitor dossiers generate after you upgrade. We profile each rival we discovered (positioning, pricing or "not published", strengths and weaknesses, all from their real site) and end with a comparison against your product. For now, see the competitor list in this column.
`;



export function isRealCompetitorDossier(contentMd: string | null | undefined): boolean {
  if (!contentMd) return false;
  const t = contentMd.trim();
  return t !== '' && t !== COMPETITOR_ANALYSIS_PLACEHOLDER.trim();
}

// ─── helpers used by the route ────────────────────────────────────────────────

/**
 * Pull the "Top Themes" section out of a generated customer_research doc, to
 * ground the marketing_strategy doc without making it restate the research.
 * Returns '' if the section is absent.
 */
export function extractThemesHint(customerResearchMd: string): string {
  const markedThemesHeading = customerResearchMd.match(CUSTOMER_THEMES_MARKED_H2);
  const legacyThemesHeading = customerResearchMd.match(
    /^##[ \t]+(?:Top Themes|Главные темы|Основные темы|Ключевые темы)[ \t]*\r?$/im,
  );
  const themesHeading = markedThemesHeading ?? legacyThemesHeading;
  if (themesHeading?.index === undefined) return '';

  const bodyStart = themesHeading.index + themesHeading[0].length;
  const remainder = customerResearchMd.slice(bodyStart);
  const nextH2Offset = remainder.search(/^##[ \t]+[^\r\n]+\r?$/m);
  const themesSection =
    nextH2Offset === -1 ? remainder : remainder.slice(0, nextH2Offset);
  return themesSection.slice(0, 800).trim();
}
