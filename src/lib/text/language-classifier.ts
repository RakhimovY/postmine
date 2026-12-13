import 'server-only';

import { francAll } from 'franc';
import { iso6393To1 } from 'iso-639-3';
import { detectScript } from './detect-script';
import type { SupportedLanguageTag } from './language-tags';

export { SUPPORTED_LANGUAGE_TAGS, type SupportedLanguageTag } from './language-tags';

const ISO6393_PATTERN = /^[a-z]{3}$/u;

export type LanguageClassification =
  | { confidence: 'known'; languageTag: SupportedLanguageTag }
  | { confidence: 'unknown'; languageTag: null };

const MINIMUM_LETTERS = 20;
const MINIMUM_SCORE_MARGIN = 0.15;
const SUPPORTED_LANGUAGE_TAG_RECORD: Record<SupportedLanguageTag, true> = {
  en: true,
};
const URL_PATTERN = /(?:https?:\/\/|www\.)\S+/giu;
const HANDLE_PATTERN = /(^|\s)@\p{L}[\p{L}\p{N}_]*/gu;
const isSupportedLanguageTag = (value: string): value is SupportedLanguageTag => (
  value in SUPPORTED_LANGUAGE_TAG_RECORD
);

function canonicalPrimaryTag(iso6393: string): string | null {
  const normalizedCode = iso6393.toLowerCase();
  if (!ISO6393_PATTERN.test(normalizedCode) || normalizedCode === 'und') return null;

  const primaryTag = (iso6393To1[normalizedCode] ?? normalizedCode).toLowerCase();
  return /^[a-z]{2,3}$/u.test(primaryTag) ? primaryTag : null;
}

function normalizeClassifierInput(value: string): string {
  const withoutExternalTokens = value
    .normalize('NFKC')
    .replace(URL_PATTERN, ' ')
    .replace(HANDLE_PATTERN, '$1');
   
  return withoutExternalTokens
    .split(/\s+/u)
    .filter((token) => !/\p{N}/u.test(token))
    .flatMap((token) => token.match(/\p{L}+/gu) ?? [])
    .join(' ');
}

function hasMaterialLatinCyrillicMix(value: string, letterCount: number): boolean {
  const latinCount = detectScript(value, 'en').characters.length;
  const cyrillicCount = detectScript(value, 'ru').characters.length;
  const minorityCount = Math.min(latinCount, cyrillicCount);

  return minorityCount >= MINIMUM_LETTERS && minorityCount / letterCount >= 0.2;
}

function rankCanonicalLanguages(value: string): Array<[string, number]> {
  const groupedScores = new Map<string, number>();
  for (const [iso6393, score] of francAll(value, { minLength: MINIMUM_LETTERS })) {
    const languageTag = canonicalPrimaryTag(iso6393);
    if (!languageTag) continue;
    const previousScore = groupedScores.get(languageTag);
    if (previousScore === undefined || score > previousScore) {
      groupedScores.set(languageTag, score);
    }
  }

  return [...groupedScores].sort((left, right) => right[1] - left[1]);
}

export function isKnownTargetLanguage(
  value: string,
  expectedLanguage: SupportedLanguageTag,
): boolean {
  const normalized = normalizeClassifierInput(value);
  const letterCount = normalized.match(/\p{L}/gu)?.length ?? 0;
  if (letterCount < MINIMUM_LETTERS) return false;

  const [languageTag] = rankCanonicalLanguages(normalized)[0] ?? [];
  return languageTag === expectedLanguage;
}

export function classifyLanguage(value: string): LanguageClassification {
  const normalized = normalizeClassifierInput(value);
  const letterCount = normalized.match(/\p{L}/gu)?.length ?? 0;
  if (letterCount < MINIMUM_LETTERS || hasMaterialLatinCyrillicMix(normalized, letterCount)) {
    return { confidence: 'unknown', languageTag: null };
  }

  const ranked = rankCanonicalLanguages(normalized);
  const [languageTag, topScore] = ranked[0] ?? [];
  if (
    !languageTag
    || topScore === undefined
    || !isSupportedLanguageTag(languageTag)
  ) {
    return { confidence: 'unknown', languageTag: null };
  }
   

  const runnerUpScore = ranked.find(([candidate]) => (
    candidate !== languageTag && isSupportedLanguageTag(candidate)
  ))?.[1] ?? 0;
  if (topScore - runnerUpScore < MINIMUM_SCORE_MARGIN) {
    return { confidence: 'unknown', languageTag: null };
  }

  return { confidence: 'known', languageTag };
}


