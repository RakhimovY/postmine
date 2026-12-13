/** Shared site-derived voice guidance used by live Find reply drafting. */

import type { ProductProfile } from '@/lib/projects/project-body-schema';

export function voiceDirective(
  profile: ProductProfile,
  siblingTexts: readonly string[] = [],
  longForm = false,
): string {
  const bv = profile.brand_voice;
  const tone = (bv?.tone || '').trim();
  const { referential } = classifyBrandVoiceWords(profile);
  const stylistic = brandVoiceStylisticPhrases(profile);
  const budgetedStylistic = stylisticPhrasesInBudget(profile, stylistic);
  const siblingMatchAnalysis = analyzeStylisticPhraseMatches(profile, stylistic, siblingTexts);
  const budgetAnalysis = stylisticPhraseBudgetAnalysis(
    profile,
    stylistic,
    siblingMatchAnalysis,
  );
  const stylisticAllowance = stylisticPhraseAllowance(
    budgetAnalysis.eligiblePhraseCount,
    longForm,
  );
  const avoid = (bv?.avoid || []).map((w) => w.trim()).filter(Boolean);
  if (!tone && referential.length === 0 && stylistic.length === 0 && avoid.length === 0) {
    return 'Write in a natural, human founder voice that matches how the product presents itself on its site. Avoid generic marketing-speak and AI filler.';
  }
  const siblingUses = countStylisticPhraseMatches(budgetAnalysis.matchesByText);
  const remainingStylisticUses = Math.max(0, stylisticAllowance - siblingUses);
  const lines = ['Write in the brand voice derived from the site, with fresh wording for every sibling post:'];
  if (tone) lines.push(`- tone: ${tone}`);
  if (referential.length) {
    lines.push(
      `- product and domain vocabulary may repeat when factually needed: ${referential.join(', ')}`,
    );
  }
  if (profile.brand_voice.words.length) {
    lines.push(
      longForm
        ? `- extracted product vocabulary may repeat naturally when useful: ${profile.brand_voice.words.join(', ')}`
        : `- extracted product vocabulary may repeat across sibling posts, but use each term at most once per post: ${profile.brand_voice.words.join(', ')}`,
    );
  }
  if (budgetedStylistic.length && remainingStylisticUses === 0) {
    lines.push(
      '- A sibling post already used site-derived signature language and exhausted this sibling set\'s allowance. Keep the tone and attitude, but do not copy another stylistic phrase, slogan, or metaphor verbatim.',
    );
  } else if (budgetedStylistic.length) {
    lines.push(`- stylistic site language is optional style evidence, not required copy: ${budgetedStylistic.join(', ')}`);
    const allowanceLabel =
      remainingStylisticUses === 1
        ? 'ONE stylistic word or phrase'
        : `${remainingStylisticUses} distinct stylistic words or phrases`;
    lines.push(
      `- At most ${allowanceLabel} may appear verbatim in this post. The sibling set may use ${stylisticAllowance} in total. Never reproduce a full slogan or metaphor; express the rest in fresh wording so sibling posts vary.`,
    );
  }
  if (avoid.length) lines.push(`- avoid these words / registers: ${avoid.join(', ')}`);
  lines.push('Keep the voice consistent and human without turning site vocabulary into a repeated hook.');
  return lines.join('\n');
}

function stylisticPhraseAllowance(
  stylisticPhraseCount: number,
  longForm = false,
): number {
  return longForm
    ? Math.max(1, stylisticPhraseCount)
    : Math.max(1, Math.ceil(stylisticPhraseCount / 6));
}

interface StylisticPhraseMatch {
  raw: string;
  normalized: string;
}

interface StylisticPhraseMatchAnalysis {
  eligiblePhraseCount: number;
  matchesByText: StylisticPhraseMatch[][];
}

function countStylisticPhraseMatches(
  matchesByText: readonly (readonly StylisticPhraseMatch[])[],
): number {
  return matchesByText.reduce((total, matches) => total + matches.length, 0);
}

/** Brand vocabulary is repeatable terminology; taglines remain in the strict sibling-set budget. */
function stylisticPhraseBudgetAnalysis(
  profile: ProductProfile,
  signaturePhrases: readonly string[],
  analysis: StylisticPhraseMatchAnalysis,
): StylisticPhraseMatchAnalysis {
  const budgetedPhrases = stylisticPhrasesInBudget(profile, signaturePhrases);
  const budgetedNormalized = new Set(budgetedPhrases.map(normalizeStylisticMatchText));
  const eligibleBudgetedPhrases = budgetedPhrases.filter((phrase) => {
    const normalized = normalizeStylisticMatchText(phrase);
    return normalized.length >= 8;
  });
  return {
    eligiblePhraseCount: eligibleBudgetedPhrases.length,
    matchesByText: analysis.matchesByText.map((matches) =>
      matches.filter((phrase) => budgetedNormalized.has(phrase.normalized)),
    ),
  };
}

function stylisticPhrasesInBudget(
  profile: ProductProfile,
  signaturePhrases: readonly string[],
): string[] {
  const brandWords = new Set(profile.brand_voice.words.map(normalizeStylisticMatchText));
  return signaturePhrases.filter(
    (phrase) => !brandWords.has(normalizeStylisticMatchText(phrase)),
  );
}

/**
 * One matcher for both prompt budgeting and deterministic enforcement. It intentionally
 * preserves punctuation for exact matching and adds fuzzy anchors only to tagline units.
 */
function analyzeStylisticPhraseMatches(
  profile: ProductProfile,
  signaturePhrases: readonly string[],
  texts: readonly string[],
): StylisticPhraseMatchAnalysis {
  const eligible = signaturePhrases
    .map((phrase) => {
      const normalized = normalizeStylisticMatchText(phrase);
      return {
        raw: phrase.slice(0, 120),
        normalized,
      };
    })
    .filter((phrase) => phrase.normalized.length >= 8);
  const matchesByText = texts.map((text) => {
    const normalized = normalizeStylisticMatchText(text);
    return eligible
      .filter((phrase) => normalized.includes(phrase.normalized))
      .filter(
        (phrase, _index, matches) =>
          !matches.some(
            (other) =>
              other.normalized !== phrase.normalized &&
              other.normalized.includes(phrase.normalized),
          ),
      )
      .map(({ raw, normalized: phrase }) => ({ raw, normalized: phrase }));
  });

  return { eligiblePhraseCount: eligible.length, matchesByText };
}

/** Separate repeatable product/domain terms from sentence-level stylistic language. */
function classifyBrandVoiceWords(profile: ProductProfile): {
  referential: string[];
  stylistic: string[];
} {
  return partitionBrandVoiceWords(profile.brand_voice.words, brandVoiceReferentialTexts(profile));
}

/**
 * Build the capped style set without widening referential evidence. Tagline sentence units are
 * appended only after brand_voice.words has been partitioned because tagline is marketing prose,
 * not evidence that can circularly exempt its own wording.
 */
function brandVoiceStylisticPhrases(
  profile: ProductProfile,
  words: readonly string[] = profile.brand_voice.words,
): string[] {
  const { stylistic } = partitionBrandVoiceWords(words, brandVoiceReferentialTexts(profile));
  const phrases = [
    ...stylistic,
    ...profile.tagline
      .split(/[.!?]+/u)
      .map((phrase) => phrase.trim())
      .filter(Boolean),
  ];
  const seen = new Set<string>();
  return phrases.filter((phrase) => {
    const normalized = normalizeSignatureText(phrase);
    if (!normalized || seen.has(normalized)) return false;
    seen.add(normalized);
    return true;
  });
}

/** One source of truth for profile text that may name products, audiences, or domain objects. */
function brandVoiceReferentialTexts(profile: ProductProfile): string[] {
  const primary = profile.primary_search_evidence;
  return [
    // Marketing prose is intentionally excluded: brand_voice.words is extracted from the same
    // copy, so one_liner/value_prop containment would circularly exempt the site's slogans.
    profile.name,
    profile.category,
    profile.icp,
    ...profile.features.map((feature) => feature.title),
    ...profile.pain_terms,
    primary?.offer ?? '',
    primary?.icp ?? '',
    primary?.problem ?? '',
  ];
}

/** Classify mixed extractor output using only explicit referential source text. */
function partitionBrandVoiceWords(
  words: readonly string[],
  referentialTexts: readonly string[],
): { referential: string[]; stylistic: string[] } {
  const normalizedReferences = referentialTexts.map(normalizeSignatureText).filter(Boolean);
  const exactReferences = normalizedReferences.map((text) => ` ${text} `);
  const referential: string[] = [];
  const stylistic: string[] = [];
  const seen = new Set<string>();

  for (const raw of words) {
    const word = raw.trim();
    const normalized = normalizeSignatureText(word);
    if (!word || !normalized || seen.has(normalized)) continue;
    seen.add(normalized);
    const target = ` ${normalized} `;
    const namesAProductTerm =
      !containsFirstPersonOrNegation(normalized) &&
      exactReferences.some((reference) => reference.includes(target));
    (namesAProductTerm ? referential : stylistic).push(word);
  }

  return { referential, stylistic };
}

const FIRST_PERSON_OR_NEGATION_TOKENS = new Set([
  'i',
  'me',
  'my',
  'our',
  'ours',
  'us',
  'we',
  'cannot',
  'cant',
  'dont',
  'never',
  'not',
  'wont',
]);

function containsFirstPersonOrNegation(phrase: string): boolean {
  return phrase.split(' ').some((token) => FIRST_PERSON_OR_NEGATION_TOKENS.has(token));
}

function normalizeStylisticMatchText(text: string): string {
  return text.normalize('NFKC').toLocaleLowerCase().replace(/\s+/g, ' ').trim();
}

function normalizeSignatureText(text: string): string {
  return text
    .normalize('NFKC')
    .toLocaleLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}
