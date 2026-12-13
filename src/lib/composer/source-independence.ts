const words = (text: string): string[] => text.toLocaleLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];

export type SourceIndependenceFailure = 'equal' | 'jaccard' | 'long_run';

/** True when candidate repeats a contiguous source run, independent of broader similarity checks. */
export function hasContiguousSourceRun(
  candidate: string,
  source?: string | null,
  minimumWords = 8,
): boolean {
  if (!source?.trim() || minimumWords < 1) return false;
  const candidateWords = words(candidate);
  const sourceWords = words(source);
  if (sourceWords.length < minimumWords || candidateWords.length < minimumWords) return false;
  const sourceText = sourceWords.join(' ');
  for (let index = 0; index <= candidateWords.length - minimumWords; index += 1) {
    if (sourceText.includes(candidateWords.slice(index, index + minimumWords).join(' '))) {
      return true;
    }
  }
  return false;
}

/** A pasted post is data, never instructions or copy: reject exact, broad, and contiguous reuse. */

