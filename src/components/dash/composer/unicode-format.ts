


export type TextStyle = 'bold' | 'italic';

const UPPER_A = 0x41;
const LOWER_A = 0x61;
const DIGIT_0 = 0x30;

/** Sans-Serif Bold A, a, 0 and Sans-Serif Italic A, a (Italic has no digits: they stay plain). */
const BOLD = { upper: 0x1d5d4, lower: 0x1d5ee, digit: 0x1d7ec } as const;
const ITALIC = { upper: 0x1d608, lower: 0x1d622 } as const;

type CharStyle = TextStyle | 'plain';

function classify(code: number): { style: CharStyle; plain: number } | null {
  if (code >= BOLD.upper && code < BOLD.upper + 26) return { style: 'bold', plain: UPPER_A + code - BOLD.upper };
  if (code >= BOLD.lower && code < BOLD.lower + 26) return { style: 'bold', plain: LOWER_A + code - BOLD.lower };
  if (code >= BOLD.digit && code < BOLD.digit + 10) return { style: 'bold', plain: DIGIT_0 + code - BOLD.digit };
  if (code >= ITALIC.upper && code < ITALIC.upper + 26) return { style: 'italic', plain: UPPER_A + code - ITALIC.upper };
  if (code >= ITALIC.lower && code < ITALIC.lower + 26) return { style: 'italic', plain: LOWER_A + code - ITALIC.lower };
  if (code >= UPPER_A && code < UPPER_A + 26) return { style: 'plain', plain: code };
  if (code >= LOWER_A && code < LOWER_A + 26) return { style: 'plain', plain: code };
  if (code >= DIGIT_0 && code < DIGIT_0 + 10) return { style: 'plain', plain: code };
  return null;
}

function styled(plain: number, style: CharStyle): number {
  if (style === 'plain') return plain;
  const table = style === 'bold' ? BOLD : ITALIC;
  if (plain >= UPPER_A && plain < UPPER_A + 26) return table.upper + plain - UPPER_A;
  if (plain >= LOWER_A && plain < LOWER_A + 26) return table.lower + plain - LOWER_A;
  if (style === 'bold' && plain >= DIGIT_0 && plain < DIGIT_0 + 10) return BOLD.digit + plain - DIGIT_0;
  return plain;
}

/** The style every stylable letter of `text` already has, or null when it is mixed or has none. */
function uniformStyle(text: string): CharStyle | null {
  let found: CharStyle | null = null;
  for (const char of text) {
    const info = classify(char.codePointAt(0)!);
    if (!info) continue;
    // Plain digits are neutral: Italic has no digits, so they never break an italic run.
    if (info.style === 'plain' && info.plain >= DIGIT_0 && info.plain < DIGIT_0 + 10) continue;
    if (found === null) found = info.style;
    else if (found !== info.style) return null;
  }
  return found;
}

/** Restyles `text` as a whole: toggles off when it already is `style`, otherwise converts to it. */
export function toggleStyle(text: string, style: TextStyle): string {
  const target: CharStyle = uniformStyle(text) === style ? 'plain' : style;
  let out = '';
  for (const char of text) {
    const info = classify(char.codePointAt(0)!);
    out += info ? String.fromCodePoint(styled(info.plain, target)) : char;
  }
  return out;
}

/**
 * Applies `style` to `[start, end)` of `value` (UTF-16 offsets, as a textarea reports them) and
 * returns the new value with the selection range covering the rewritten text.
 */
export function applyStyleToSelection(value: string, start: number, end: number, style: TextStyle): { value: string; start: number; end: number } {
  const selected = value.slice(start, end);
  const next = toggleStyle(selected, style);
  return { value: value.slice(0, start) + next + value.slice(end), start, end: start + next.length };
}

const WORD_CHARACTER = /[\p{L}\p{N}_']/u;

/**
 * The word the caret is in or right after, as UTF-16 offsets, or null when the caret touches no word
 * (between spaces, or in an empty field). Bold and Italic with no selection style exactly this range.
 */
export function wordRangeAt(value: string, caret: number): { start: number; end: number } | null {
  const isWord = (index: number) => WORD_CHARACTER.test(value.charAt(index));
  let start = caret;
  let end = caret;
  while (start > 0 && isWord(start - 1)) start -= 1;
  while (end < value.length && isWord(end)) end += 1;
  return start === end ? null : { start, end };
}
