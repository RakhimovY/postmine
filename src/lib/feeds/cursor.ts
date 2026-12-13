


import { createHash } from 'node:crypto';

import type { RotationPosition } from './members';
import type { FeedsMode } from './query';

/** A provider cursor and the hash of the query it belongs to ('' / undefined = first page). */
export interface ProviderPosition {
  providerCursor: string;
  queryHash?: string;
}

export interface TopContinuation extends ProviderPosition {
  state: 'pending' | 'failed' | 'exhausted';
}

export interface TopNetworkCursor {
  generation: string;
  nextOffset: number;
  rotation: number;
  exhausted: boolean;
  /** Live intervals only; gaps before nextOffset have already been consumed. */
  chunks: Array<TopContinuation & { offset: number; endOffset: number }>;
}

export interface TopRoundCursor {
  topic: TopContinuation;
  network: TopNetworkCursor;
}

export interface DiscoverCursor extends ProviderPosition {
  sinceTime: number;
  mode: FeedsMode;
  keywordsHash: string;
  network?: RotationPosition;
  top?: TopRoundCursor;
  /** Internal Home/latest profile only; ordinary encoders omit this field. */
  purpose?: 'home';
}

export interface PeopleCursor extends ProviderPosition {
  feedId: string;
  rotation: RotationPosition;
  sinceTime: number;
}

 
export function keywordsHash(keywords: readonly string[], relevanceAnchor?: string): string {
  const bound = relevanceAnchor === undefined ? keywords : [keywords, relevanceAnchor];
  return createHash('sha256').update(JSON.stringify(bound)).digest('hex').slice(0, 32);
}

export function providerQueryHash(query: string): string {
  return createHash('sha256').update(query).digest('hex').slice(0, 32);
}

/** The provider cursor to send with `query`: the saved one only when it was issued for exactly this query. */
export function providerContinuation(saved: ProviderPosition, query: string): string | undefined {
  return saved.providerCursor !== '' && saved.queryHash === providerQueryHash(query) ? saved.providerCursor : undefined;
}

/** The position after a page of `query` whose provider next cursor is `nextCursor`. */
export function nextProviderPosition(nextCursor: string, query: string): ProviderPosition {
  return { providerCursor: nextCursor, queryHash: providerQueryHash(query) };
}

function encode(value: Record<string, unknown>): string {
  return Buffer.from(JSON.stringify(value)).toString('base64url');
}

function decode(raw: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

const isOffset = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
const isSinceTime = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value > 0;

function rotationFields(position: RotationPosition): Record<string, unknown> {
  return { g: position.generation, o: position.offset };
}

function rotationOf(parsed: Record<string, unknown>): RotationPosition | null {
  const { g, o } = parsed;
  if (typeof g !== 'string' || !isOffset(o)) return null;
  return { generation: g, offset: o };
}

function providerFields(position: ProviderPosition): Record<string, unknown> {
  return { p: position.providerCursor, ...(position.queryHash === undefined ? {} : { q: position.queryHash }) };
}

function providerOf(parsed: Record<string, unknown>): ProviderPosition | null {
  const { p, q } = parsed;
  if (typeof p !== 'string' || (q !== undefined && typeof q !== 'string')) return null;
  return q === undefined ? { providerCursor: p } : { providerCursor: p, queryHash: q };
}

function topContinuationOf(value: unknown): TopContinuation | null {
  if (!Array.isArray(value) || value.length !== 3) return null;
  const [state, p, q] = value;
  const provider = providerOf({ p, q: q === null ? undefined : q });
  return provider && (state === 'pending' || state === 'failed' || state === 'exhausted')
    ? { ...provider, state }
    : null;
}

function topRoundOf(value: unknown): TopRoundCursor | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const { topic: rawTopic, network: rawNetwork } = value as Record<string, unknown>;
  const topic = topContinuationOf(rawTopic);
  if (!topic || !rawNetwork || typeof rawNetwork !== 'object' || Array.isArray(rawNetwork)) return null;
  const { g: generation, o: nextOffset, r: rotation, e: exhausted, c: rawChunks } = rawNetwork as Record<string, unknown>;
  if (typeof generation !== 'string' || !isOffset(nextOffset) || !isOffset(rotation)
    || typeof exhausted !== 'boolean' || !Array.isArray(rawChunks)) return null;
  const chunks: TopNetworkCursor['chunks'] = [];
  for (const raw of rawChunks) {
    const continuation = Array.isArray(raw) ? topContinuationOf(raw.slice(2)) : null;
    const offset = Array.isArray(raw) ? raw[0] : undefined;
    const endOffset = Array.isArray(raw) ? raw[1] : undefined;
    if (!continuation || !isOffset(offset) || !isOffset(endOffset) || offset >= endOffset || endOffset > nextOffset
      || (chunks.length > 0 && offset < chunks[chunks.length - 1].endOffset)) return null;
    chunks.push({ ...continuation, offset, endOffset });
  }
  if (chunks.length === 0 ? rotation !== 0 : rotation >= chunks.length) return null;
  return { topic, network: { generation, nextOffset, rotation, exhausted, chunks } };
}

export function encodeDiscoverCursor(cursor: DiscoverCursor): string {
  // Only live intervals are retained; completed coverage is implicit in their gaps and
  // nextOffset. Cursor size depends on pending work, not the total number of visited chunks.
  const continuation = (position: TopContinuation) => [
    position.state,
    position.state === 'exhausted' ? '' : position.providerCursor,
    position.state === 'exhausted' ? null : position.queryHash ?? null,
  ];
  return encode({
    v: cursor.top === undefined ? 1 : 2,
    ...providerFields(cursor),
    s: cursor.sinceTime,
    m: cursor.mode,
    k: cursor.keywordsHash,
    ...(cursor.purpose === undefined ? {} : { purpose: cursor.purpose }),
    ...(cursor.network === undefined ? {} : { n: rotationFields(cursor.network) }),
    ...(cursor.top === undefined ? {} : {
      top: {
        topic: continuation(cursor.top.topic),
        network: {
          g: cursor.top.network.generation, o: cursor.top.network.nextOffset,
          r: cursor.top.network.rotation, e: cursor.top.network.exhausted,
          c: cursor.top.network.chunks.map((chunk) => [chunk.offset, chunk.endOffset, ...continuation(chunk)]),
        },
      },
    }),
  });
}

/** Decodes both legacy single-phase cursors and concurrent Top round cursors. */
export function decodeDiscoverCursor(raw: string, purpose?: 'home'): DiscoverCursor | null {
  const parsed = decode(raw);
  if (!parsed) return null;
  if (parsed.purpose !== purpose) return null;
  if (purpose === 'home' && (parsed.v !== 1 || parsed.m !== 'latest' || parsed.n !== undefined || parsed.top !== undefined)) return null;
  const { v, s, m, k, n } = parsed;
  const provider = providerOf(parsed);
  if ((v !== 1 && v !== 2) || !provider || !isSinceTime(s)) return null;
  if ((m !== 'top' && m !== 'latest') || typeof k !== 'string' || k.length === 0) return null;
  if (v === 2) {
    const top = topRoundOf(parsed.top);
    return top && m === 'top' && n === undefined
      ? { ...provider, sinceTime: s, mode: m, keywordsHash: k, top }
      : null;
  }
  if (n === undefined) return { ...provider, sinceTime: s, mode: m, keywordsHash: k, ...(purpose === undefined ? {} : { purpose }) };
  const network = n && typeof n === 'object' && !Array.isArray(n) ? rotationOf(n as Record<string, unknown>) : null;
  if (!network || m !== 'top') return null;
  return { ...provider, sinceTime: s, mode: m, keywordsHash: k, network };
}

export function encodePeopleCursor(cursor: PeopleCursor): string {
  return encode({ v: 1, f: cursor.feedId, ...rotationFields(cursor.rotation), ...providerFields(cursor), s: cursor.sinceTime });
}

/** Null for anything that is not a well-formed people cursor. */
export function decodePeopleCursor(raw: string): PeopleCursor | null {
  const parsed = decode(raw);
  if (!parsed) return null;
  const { v, f, s } = parsed;
  const rotation = rotationOf(parsed);
  const provider = providerOf(parsed);
  if (v !== 1 || typeof f !== 'string' || !rotation || !provider || !isSinceTime(s)) return null;
  return { feedId: f, rotation, ...provider, sinceTime: s };
}
