/** Feeds query bytes are frozen in cursors; all provider operators belong to the gateway builder. */
import { buildXQuery, sanitizeXQueryTerm } from '@/lib/x-gateway/query';
import type { XQueryAtom, XQueryInput } from '@/lib/x-gateway/query';

export const FEEDS_WINDOW_HOURS = 24;
export const FEEDS_MIN_LIKES = 5;
export const FEEDS_MAX_QUERY_LENGTH = 512;
export type FeedsMode = 'top' | 'latest';
export function displayQuery(keywords: readonly string[]): string { return keywords.join(', '); }

/** Sanitized literal atoms, never a parsed or concatenated provider query. */
export function buildKeywordClause(keywords: readonly string[]): XQueryAtom[] | null {
  const atoms = keywords.map(sanitizeXQueryTerm).filter(Boolean).map((term) => ({ term }));
  return atoms.length ? atoms : null;
}
export function buildDiscoverQuery(keywordClause: readonly XQueryAtom[], sinceTime: number, purpose?: 'home'): XQueryInput {
  return { anyOf: [keywordClause], groupWords: true, lang: 'en', excludeReplies: true,
    excludeRetweets: true, ...(purpose === 'home' ? {} : { minFaves: FEEDS_MIN_LIKES }), since: sinceTime };
}
export function buildMembersQuery(handles: readonly string[], keywordClause: readonly XQueryAtom[] | null, sinceTime: number): XQueryInput {
  return { anyOf: [handles.map((from) => ({ from })), ...(keywordClause === null ? [] : [keywordClause])],
    groupWords: true, lang: 'en', excludeReplies: true, excludeRetweets: true, since: sinceTime };
}
export interface FeedsMemberQuery { query: string; input: XQueryInput; count: number }
/** Pack whole handles in rank order while retaining the structured input for dispatch. */
export function memberChunkQuery(handles: readonly string[], offset: number, keywordClause: readonly XQueryAtom[] | null,
  sinceTime: number): FeedsMemberQuery {
  const chunk: string[] = [];
  let query = '';
  let input: XQueryInput = {};
  for (let index = offset; index < handles.length; index++) {
    chunk.push(handles[index]);
    const nextInput = buildMembersQuery(chunk, keywordClause, sinceTime);
    const next = buildXQuery(nextInput);
    if (!next.ok) { chunk.pop(); break; }
    if (chunk.length > 1 && next.query.length > FEEDS_MAX_QUERY_LENGTH) { chunk.pop(); break; }
    input = nextInput; query = next.query;
  }
  return { query, input, count: chunk.length };
}
