export const X_HANDLE = /^[A-Za-z0-9_]{1,15}$/;

export type XQueryAtom = { term: string } | { phrase: string } | { from: string }
  | { to: string } | { mention: string };
export interface XQueryInput {
  terms?: readonly string[];
  phrases?: readonly string[];
  anyOf?: readonly (readonly XQueryAtom[])[];
  from?: string;
  to?: string;
  mention?: string;
  excludeFrom?: string;
  lang?: string;
  minReplies?: number;
  minFaves?: number;
  since?: number;
  until?: number;
  excludeRetweets?: boolean;
  excludeReplies?: boolean;
  excludeQuotes?: boolean;
  repliesOnly?: boolean;
  /** Feeds groups multiword literals unquoted, matching its persisted query bytes. */
  groupWords?: boolean;
  /** Explicit typed ordering preserves existing cursor/query identity bytes. */
  order?: readonly XQueryField[];
}
export type XQueryField = Exclude<keyof XQueryInput, 'groupWords' | 'order'>;
export type XQueryResult = { ok: true; query: string } | { ok: false; reason: 'invalid_request'; field: string };

/** User/AI text can never become a provider operator. */
export function sanitizeXQueryTerm(value: string): string {
  return value.replace(/["'“”‘’():]/g, ' ').split(/\s+/)
    .map((word) => word.replace(/^-+/, ''))
    .filter((word) => word.length > 0 && !/^(?:OR|AND|NOT)$/i.test(word)).join(' ');
}

const OPERATOR_NAMES = {
  from: 'from', to: 'to', excludeFrom: '-from', lang: 'lang',
  minReplies: 'min_replies', minFaves: 'min_faves', since: 'since_time', until: 'until_time',
} as const;

const DEFAULT_ORDER: readonly XQueryField[] = [
  'terms', 'phrases', 'anyOf', 'from', 'to', 'mention', 'excludeFrom', 'lang',
  'excludeReplies', 'excludeRetweets', 'excludeQuotes', 'repliesOnly',
  'minReplies', 'minFaves', 'since', 'until',
];

export function buildXQuery(input: XQueryInput): XQueryResult {
  for (const field of ['from', 'to', 'mention', 'excludeFrom'] as const) {
    if (input[field] !== undefined && !X_HANDLE.test(input[field]!)) return { ok: false, reason: 'invalid_request', field };
  }
  if (input.lang !== undefined && !/^[a-z]{2,3}$/.test(input.lang)) return { ok: false, reason: 'invalid_request', field: 'lang' };
  for (const field of ['minReplies', 'minFaves', 'since', 'until'] as const) {
    const value = input[field];
    if (value !== undefined && (!Number.isSafeInteger(value) || ((field === 'minReplies' || field === 'minFaves') && value < 0))) return { ok: false, reason: 'invalid_request', field };
  }
  const literal = (value: string, phrase: boolean) => {
    const clean = sanitizeXQueryTerm(value);
    if (!clean) return '';
    return phrase ? `"${clean}"` : input.groupWords && clean.includes(' ') ? `(${clean})` : clean;
  };
  const groups: string[] = [];
  for (const group of input.anyOf ?? []) {
    const atoms: string[] = [];
    for (const atom of group) {
      if ('term' in atom) atoms.push(literal(atom.term, false));
      else if ('phrase' in atom) atoms.push(literal(atom.phrase, true));
      else {
        const field = 'from' in atom ? 'from' : 'to' in atom ? 'to' : 'mention';
        const handle = 'from' in atom ? atom.from : 'to' in atom ? atom.to : atom.mention;
        if (!X_HANDLE.test(handle)) return { ok: false, reason: 'invalid_request', field: `anyOf.${field}` };
        atoms.push(field === 'mention' ? `@${handle}` : `${field}:${handle}`);
      }
    }
    const present = atoms.filter(Boolean);
    if (present.length) groups.push(`(${present.join(' OR ')})`);
  }
  const fields: Partial<Record<XQueryField, string>> = {
    terms: (input.terms ?? []).map((term) => literal(term, false)).filter(Boolean).join(' '),
    phrases: (input.phrases ?? []).map((phrase) => literal(phrase, true)).filter(Boolean).join(' '),
    anyOf: groups.join(' '),
  };
  for (const field of ['from', 'to', 'excludeFrom', 'lang', 'minReplies', 'minFaves', 'since', 'until'] as const) {
    const value = input[field];
    if (value !== undefined) fields[field] = `${OPERATOR_NAMES[field]}:${value}`;
  }
  if (input.mention) fields.mention = `@${input.mention}`;
  if (input.excludeRetweets) fields.excludeRetweets = '-filter:nativeretweets';
  if (input.excludeReplies) fields.excludeReplies = '-filter:replies';
  if (input.excludeQuotes) fields.excludeQuotes = '-filter:quote';
  if (input.repliesOnly) fields.repliesOnly = 'filter:replies';
  const order = input.order ?? DEFAULT_ORDER;
  if (input.order && (new Set(order).size !== order.length || order.some((field) => !DEFAULT_ORDER.includes(field)))) return { ok: false, reason: 'invalid_request', field: 'order' };
  const query = [...order, ...DEFAULT_ORDER.filter((field) => !order.includes(field))]
    .map((field) => fields[field]).filter(Boolean).join(' ');
  return { ok: true, query };
}
