export type DetectableScriptLanguage = 'en' | 'ru';

export interface ScriptDetection {
  /** Individual target-script characters, used when callers compare letter counts. */
  characters: string[];
  /** Contiguous target-script runs, used when callers tokenize words or stems. */
  runs: string[];
  /** Whether the value contains at least one target-script character. */
  contains: boolean;
  /** Every character must be target script, a number, or an ASCII hyphen; empty input is false. */
  isToken: boolean;
}

/**
 * Canonical Latin/Cyrillic detector.
 *
 * Callers intentionally use different units: document validation compares individual
 * characters, while Russian stemming consumes contiguous runs. `isToken` preserves the
 * stricter query-token contract and therefore must not be inferred from `contains`.
 * The document viewer now recognizes the full Unicode Cyrillic script, intentionally
 * widening its former U+0400-U+04FF block-range check to the shared script contract.
 */
export function detectScript(value: string, language: DetectableScriptLanguage): ScriptDetection {
  const characterPattern = language === 'ru' ? /\p{Script=Cyrillic}/gu : /\p{Script=Latin}/gu;
  const runPattern = language === 'ru' ? /\p{Script=Cyrillic}+/gu : /\p{Script=Latin}+/gu;
  const tokenPattern = language === 'ru'
    ? /^[\p{Script=Cyrillic}\p{N}-]+$/u
    : /^[\p{Script=Latin}\p{N}-]+$/u;
  const characters = value.match(characterPattern) ?? [];

  return {
    characters,
    runs: value.match(runPattern) ?? [],
    contains: characters.length > 0,
    isToken: tokenPattern.test(value),
  };
}
