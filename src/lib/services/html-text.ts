


const NAMED_HTML_ENTITIES: Record<string, string> = {
  amp: '&',
  apos: "'",
  gt: '>',
  lt: '<',
  nbsp: ' ',
  quot: '"',
};

/** One level only: `&amp;gt;` becomes `&gt;`. */
export function decodeHtmlEntitiesOnce(input: string): string {
  return input.replace(/&(#x?[0-9a-f]+|[a-z][a-z0-9]+);/gi, (match, raw: string) => {
    const key = raw.toLowerCase();
    if (key.startsWith('#x')) {
      const code = Number.parseInt(key.slice(2), 16);
      return Number.isFinite(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : match;
    }
    if (key.startsWith('#')) {
      const code = Number.parseInt(key.slice(1), 10);
      return Number.isFinite(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : match;
    }
    return NAMED_HTML_ENTITIES[key] ?? match;
  });
}

export function decodeHtmlEntities(input: string): string {
  let out = input;
  for (let i = 0; i < 3; i++) {
    const next = decodeHtmlEntitiesOnce(out);
    if (next === out) break;
    out = next;
  }
  return out;
}



export function compactWhitespace(input: string): string {
  return input.replace(/\s+/g, ' ').trim();
}

/**
 * Hard-cut free text to `max` chars, adding NOTHING. Search providers bound text before
 * handing a candidate to the judge.
 * NOT the same helper as `truncate` in lib/log.ts: that one appends an ellipsis, because a log
 * line must show it was cut. Stored content must not grow a character nobody typed, so this one
 * stays lossless-or-shorter. Keep them separate.
 */
export function truncateRaw(text: string, max: number): string {
  return text.length <= max ? text : text.slice(0, max);
}
