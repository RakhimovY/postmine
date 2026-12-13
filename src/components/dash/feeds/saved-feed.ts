import { z } from 'zod';
import {
  FEEDS_RESULT_PROTOCOL, feedCacheIdentitySchema, feedPostSchema, feedPostsResponseSchema,
  FeedsRequestError, feedsRequest, sameFeedAuthority,
  type FeedCacheIdentity, type FeedPost, type FeedPostsResponse, type FeedRepliedProof,
} from './feeds-api';
import { EXCLUDE_POST_IDS_MAX } from './feed-format';
import { forgetReplied } from '../engage/replied-marks';

export const SAVED_FEED_POLICY = { ttlMs: 24 * 60 * 60 * 1000, ownerSnapshots: 16, totalBytes: 16 * 1024 * 1024, budgetMs: 500, cadenceMs: 10 * 60 * 1000 } as const;
const DB_NAME = 'pm.feeds.reader';
const DB_VERSION = 1;
const idSchema = z.string().regex(/^\d{1,20}$/);
const walkSchema = z.object({
  id: z.string().min(1), visited: z.array(idSchema), afterId: idSchema.nullable(),
  cursor: z.string().min(1).max(4096).nullable(), hasMore: z.boolean(), restartPending: z.boolean(),
}).refine((walk) => !walk.hasMore || walk.cursor !== null || walk.restartPending);
const readerSchema = z.object({
  schema: z.literal(1), identity: feedCacheIdentitySchema, projectId: z.string().min(1),
  posts: z.array(feedPostSchema), walks: z.array(walkSchema), pending: feedPostsResponseSchema.nullable(),
  resultsAt: z.number().finite(), coverage: z.enum(['complete', 'partial']).nullable(), memberCount: z.number().int().nonnegative().nullable(),
}).superRefine((state, ctx) => {
  const ids = new Set(state.posts.map((post) => post.id));
  if (ids.size !== state.posts.length || state.walks.some((walk) => walk.afterId !== null && !ids.has(walk.afterId))) ctx.addIssue({ code: 'custom', message: 'invalid reader membership' });
  if (state.pending && (!sameFeedAuthority(state.identity, state.pending.cacheIdentity) || state.pending.cacheIdentity.protocol !== state.identity.protocol)) ctx.addIssue({ code: 'custom', message: 'invalid pending authority' });
});
export type SavedFeedReader = z.infer<typeof readerSchema>;
export type FeedWalk = z.infer<typeof walkSchema>;
export interface FeedAnchor { id: string; offset: number }
interface BodyRow { key: string; owner: string; revision: number; receipt: string; resultsAt: number; json: string; bytes: number }
interface MetaRow { key: string; owner: string; revision: number; bodyBytes: number; members: string[]; anchor: FeedAnchor | null; lastAccess: number; lastAttempt: number; attempt: string | null; bytes: number }
export interface SavedFeedRead { reader: SavedFeedReader; revision: number; anchor: FeedAnchor | null; lastAttempt: number }
export type SavedFeedCommit = { kind: 'committed'; revision: number } | { kind: 'conflict' | 'unavailable' | 'oversize' | 'unknown' };

export function savedFeedKey(identity: FeedCacheIdentity, projectId: string): string {
  return JSON.stringify([identity.scope, projectId, identity.feedId, identity.config, identity.mode, identity.includeReplied, identity.protocol]);
}

export function parseSavedFeed(value: unknown, identity: FeedCacheIdentity, projectId: string, now = Date.now()): SavedFeedReader | null {
  const parsed = readerSchema.safeParse(value);
  if (!parsed.success || parsed.data.identity.protocol !== FEEDS_RESULT_PROTOCOL || identity.protocol !== FEEDS_RESULT_PROTOCOL
    || !sameFeedAuthority(parsed.data.identity, identity) || parsed.data.projectId !== projectId
    || parsed.data.resultsAt > now || now - parsed.data.resultsAt >= SAVED_FEED_POLICY.ttlMs) return null;
  return parsed.data;
}

function rowBytes(row: BodyRow | MetaRow): number {
  // Include the serialized byte counter itself in the store-wide accounting.
  let bytes = new TextEncoder().encode(JSON.stringify(row)).byteLength;
  for (;;) {
    const measured = new TextEncoder().encode(JSON.stringify({ ...row, bytes })).byteLength;
    if (measured === bytes) return bytes;
    bytes = measured;
  }
}

function idbRequest<T>(request: IDBRequest<T>): Promise<T> {
  const { promise, resolve, reject } = Promise.withResolvers<T>();
  request.onsuccess = () => resolve(request.result);
  request.onerror = () => reject(request.error ?? new Error('cache request failed'));
  return promise;
}

/** Separate instances exercise the real transaction/CAS contract across connections. */
export function createSavedFeedStore(factory?: IDBFactory) {
  let connection: IDBDatabase | null = null;
  let opening: Promise<IDBDatabase | null> | null = null;
  let unavailableUntil = 0;

  function open(): Promise<IDBDatabase | null> {
    if (connection) return Promise.resolve(connection);
    if (opening) return opening;
    if (Date.now() < unavailableUntil) return Promise.resolve(null);
    const indexed = factory ?? globalThis.indexedDB;
    if (!indexed) return Promise.resolve(null);
    const { promise, resolve } = Promise.withResolvers<IDBDatabase | null>();
    let request: IDBOpenDBRequest;
    try { request = indexed.open(DB_NAME, DB_VERSION); }
    catch { unavailableUntil = Date.now() + SAVED_FEED_POLICY.cadenceMs; return Promise.resolve(null); }
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains('bodies')) db.createObjectStore('bodies', { keyPath: 'key' });
        if (!db.objectStoreNames.contains('metadata')) db.createObjectStore('metadata', { keyPath: 'key' });
        // Empty auto-increment store keeps its transactional key generator across LRU deletes,
        // preventing revision ABA when an evicted key is later recreated. It retains NO rows.
        if (!db.objectStoreNames.contains('revisions')) db.createObjectStore('revisions', { autoIncrement: true });
      };
      request.onblocked = () => { unavailableUntil = Date.now() + SAVED_FEED_POLICY.cadenceMs; };
      request.onerror = () => { unavailableUntil = Date.now() + SAVED_FEED_POLICY.cadenceMs; resolve(null); };
      request.onsuccess = () => {
        const db = request.result;
        connection = db;
        db.onversionchange = () => { db.close(); if (connection === db) connection = null; };
        db.onclose = () => { if (connection === db) connection = null; };
        // Opening is deliberately NOT retired with a timed-out consumer. Healthy late success
        // becomes the next operation's connection; no second open or ten-minute slow-open penalty.
        resolve(db);
      };
    opening = promise.then(async (db) => {
      opening = null;
      if (db) await transaction(db, 'readwrite', Date.now() + SAVED_FEED_POLICY.budgetMs, async (bodies, metadata) => {
        const rows = await idbRequest<BodyRow[]>(bodies.getAll());
        const metas = await idbRequest<MetaRow[]>(metadata.getAll());
        const byKey = new Map(metas.map((meta) => [meta.key, meta]));
        const valid = new Set<string>();
        for (const row of rows) {
          let reader: SavedFeedReader | null = null;
          try {
            const parsed = readerSchema.safeParse(JSON.parse(row.json));
            if (parsed.success) reader = parseSavedFeed(parsed.data, parsed.data.identity, parsed.data.projectId);
          } catch { /* unsupported or corrupt is a whole-entry miss */ }
          const meta = byKey.get(row.key);
          if (reader && row.key === savedFeedKey(reader.identity, reader.projectId) && row.owner === reader.identity.scope
            && meta?.owner === row.owner && meta.revision === row.revision
            && Number.isSafeInteger(row.bytes) && row.bytes > 0 && meta.bodyBytes === row.bytes
            && Array.isArray(meta.members) && meta.members.length === reader.posts.length
            && meta.members.every((id, index) => id === reader.posts[index].id)
            && Number.isSafeInteger(meta.bytes) && meta.bytes > 0) valid.add(row.key);
          else { bodies.delete(row.key); metadata.delete(row.key); }
        }
        for (const meta of metas) if (!valid.has(meta.key)) metadata.delete(meta.key);
      }).catch(() => undefined);
      return db;
    });
    return opening;
  }

  async function transaction<T>(db: IDBDatabase, mode: IDBTransactionMode, deadline: number,
    work: (bodies: IDBObjectStore, metadata: IDBObjectStore, revisions: IDBObjectStore) => Promise<T>): Promise<T> {
    if (Date.now() >= deadline) throw new Error('cache deadline');
    const tx = db.transaction(['bodies', 'metadata', 'revisions'], mode);
    let expired = false;
    const timer = setTimeout(() => { expired = true; try { tx.abort(); } catch { /* already settled: outcome unknown */ } }, Math.max(0, deadline - Date.now()));
    const settled = Promise.withResolvers<void>();
    tx.oncomplete = () => expired ? settled.reject(new Error('cache commit unknown')) : settled.resolve();
    tx.onabort = tx.onerror = () => settled.reject(tx.error ?? new Error('cache aborted'));
    // Attach before work so a transaction error never produces an unhandled rejection.
    void settled.promise.catch(() => undefined);
    try {
      const value = await work(tx.objectStore('bodies'), tx.objectStore('metadata'), tx.objectStore('revisions'));
      await settled.promise;
      if (Date.now() >= deadline) throw new Error('cache deadline');
      return value;
    } catch (error) { try { tx.abort(); } catch { /* settlement already known */ } throw error; }
    finally { clearTimeout(timer); }
  }

  async function operation<T>(deadline: number, mode: IDBTransactionMode, work: (b: IDBObjectStore, m: IDBObjectStore, r: IDBObjectStore) => Promise<T>): Promise<T> {
    let timer: number | NodeJS.Timeout | undefined;
    const retired = Promise.withResolvers<null>();
    try {
      timer = globalThis.setTimeout(() => retired.resolve(null), Math.max(0, deadline - Date.now()));
      const db = await Promise.race([open(), retired.promise]);
      if (!db || Date.now() >= deadline) throw new Error('cache unavailable');
      return await transaction(db, mode, deadline, work);
    } finally { clearTimeout(timer); }
  }

  async function putMetadata(metadata: IDBObjectStore, row: MetaRow): Promise<boolean> {
    if (!Number.isSafeInteger(row.bodyBytes) || row.bodyBytes < 0) return false;
    row.bytes = rowBytes(row);
    const rows = await idbRequest<MetaRow[]>(metadata.getAll());
    let bytes = row.bodyBytes + row.bytes;
    for (const other of rows) {
      if (other.key === row.key) continue;
      if (!Number.isSafeInteger(other.bodyBytes) || other.bodyBytes < 0
        || !Number.isSafeInteger(other.bytes) || other.bytes < 0) return false;
      bytes += other.bodyBytes + other.bytes;
    }
    if (bytes > SAVED_FEED_POLICY.totalBytes) return false;
    metadata.put(row);
    return true;
  }

  return {
    async read(identity: FeedCacheIdentity, projectId: string, deadline = Date.now() + SAVED_FEED_POLICY.budgetMs): Promise<SavedFeedRead | null> {
      const key = savedFeedKey(identity, projectId);
      try {
        return await operation(deadline, 'readwrite', async (bodies, metadata) => {
          const body = await idbRequest<BodyRow | undefined>(bodies.get(key));
          const meta = await idbRequest<MetaRow | undefined>(metadata.get(key));
          if (!body) return null;
          let reader: SavedFeedReader | null = null;
          try { reader = parseSavedFeed(JSON.parse(body.json), identity, projectId); } catch { /* honest miss */ }
          if (!reader || body.owner !== identity.scope || !Number.isSafeInteger(body.revision) || body.revision <= 0) { bodies.delete(key); metadata.delete(key); return null; }
          if (Date.now() >= deadline) return null;
          if (meta) { meta.lastAccess = Date.now(); await putMetadata(metadata, meta); }
          const anchor = meta?.revision === body.revision && meta.anchor && reader.posts.some((post) => post.id === meta.anchor!.id)
            && Number.isFinite(meta.anchor.offset) ? meta.anchor : null;
          return { reader, revision: body.revision, anchor, lastAttempt: meta?.lastAttempt ?? 0 };
        });
      } catch { return null; }
    },
    async commit(reader: SavedFeedReader, expectedRevision: number, receipt: string, deadline = Date.now() + SAVED_FEED_POLICY.budgetMs): Promise<SavedFeedCommit> {
      const key = savedFeedKey(reader.identity, reader.projectId);
      const parsed = parseSavedFeed(reader, reader.identity, reader.projectId);
      if (!parsed) return { kind: 'unavailable' };
      const row: BodyRow = { key, owner: reader.identity.scope, revision: expectedRevision + 1, receipt, resultsAt: reader.resultsAt, json: JSON.stringify(reader), bytes: 0 };
      row.bytes = rowBytes(row);
      if (Date.now() >= deadline) return { kind: 'unavailable' };
      try {
        return await operation(deadline, 'readwrite', async (bodies, metadata, revisions): Promise<SavedFeedCommit> => {
          const existing = await idbRequest<BodyRow | undefined>(bodies.get(key));
          if ((existing?.revision ?? 0) !== expectedRevision) return { kind: 'conflict' };
          row.revision = await idbRequest(revisions.add(null)) as number;
          revisions.delete(row.revision);
          row.bytes = rowBytes(row);
          const oldMeta = await idbRequest<MetaRow | undefined>(metadata.get(key));
          const members = reader.posts.map((post) => post.id);
          const meta: MetaRow = { key, owner: row.owner, revision: row.revision, bodyBytes: row.bytes, members,
            anchor: oldMeta?.revision === expectedRevision && oldMeta.anchor && members.includes(oldMeta.anchor.id) ? oldMeta.anchor : null,
            lastAccess: Date.now(), lastAttempt: oldMeta?.lastAttempt ?? Date.now(), attempt: oldMeta?.attempt ?? null, bytes: 0 };
          meta.bytes = rowBytes(meta);
          if (row.bytes + meta.bytes > SAVED_FEED_POLICY.totalBytes) {
            if (existing) { bodies.delete(key); metadata.delete(key); }
            return { kind: 'oversize' };
          }
          const rows = await idbRequest<BodyRow[]>(bodies.getAll());
          const metas = await idbRequest<MetaRow[]>(metadata.getAll());
          const metaByKey = new Map(metas.map((m) => [m.key, m]));
          const peers = rows.filter((r) => r.key !== key).sort((a, b) => (metaByKey.get(a.key)?.lastAccess ?? a.resultsAt) - (metaByKey.get(b.key)?.lastAccess ?? b.resultsAt));
          const evicted = new Set<string>();
          const ownerRows = peers.filter((r) => r.owner === row.owner);
          while (ownerRows.length >= SAVED_FEED_POLICY.ownerSnapshots) evicted.add(ownerRows.shift()!.key);
          let total = row.bytes + meta.bytes + peers.reduce((bytes, r) => bytes + (evicted.has(r.key) ? 0 : r.bytes + (metaByKey.get(r.key)?.bytes ?? 0)), 0);
          // Metadata-only owned claims also contribute to the global store budget.
          const bodyKeys = new Set(rows.map((r) => r.key));
          total += metas.reduce((bytes, m) => bytes + (!bodyKeys.has(m.key) && m.key !== key ? m.bytes : 0), 0);
          for (const peer of peers) {
            if (total <= SAVED_FEED_POLICY.totalBytes) break;
            if (!evicted.has(peer.key)) { evicted.add(peer.key); total -= peer.bytes + (metaByKey.get(peer.key)?.bytes ?? 0); }
          }
          if (total > SAVED_FEED_POLICY.totalBytes) return { kind: 'unavailable' };
          for (const dropped of evicted) { bodies.delete(dropped); metadata.delete(dropped); }
          bodies.put(row); metadata.put(meta);
          return { kind: 'committed', revision: row.revision };
        });
      } catch { return { kind: 'unknown' }; }
    },
    async reconcile(identity: FeedCacheIdentity, projectId: string, expectedRevision: number, receipt: string): Promise<number | null> {
      try {
        return await operation(Date.now() + SAVED_FEED_POLICY.budgetMs, 'readonly', async (bodies) => {
          const row = await idbRequest<BodyRow | undefined>(bodies.get(savedFeedKey(identity, projectId)));
          return row && row.revision > expectedRevision && row.receipt === receipt ? row.revision : null;
        });
      } catch { return null; }
    },
    async anchor(identity: FeedCacheIdentity, projectId: string, revision: number, anchor: FeedAnchor): Promise<void> {
      if (!Number.isFinite(anchor.offset)) return;
      try {
        await operation(Date.now() + SAVED_FEED_POLICY.budgetMs, 'readwrite', async (bodies, metadata) => {
          const key = savedFeedKey(identity, projectId);
          // Only the small membership index is read; no body parse/serialization on scroll.
          const bodyKey = await idbRequest(bodies.getKey(key));
          const meta = await idbRequest<MetaRow | undefined>(metadata.get(key));
          if (!bodyKey || !meta || meta.revision !== revision || !meta.members.includes(anchor.id)) return;
          meta.anchor = anchor; meta.lastAccess = Date.now();
          await putMetadata(metadata, meta);
        });
      } catch { /* active position remains readable */ }
    },
    async claim(identity: FeedCacheIdentity, projectId: string, receipt: string, reload: boolean): Promise<'owned' | 'not-due' | 'unavailable'> {
      // Caller MUST already hold the native exclusive key lock. Its free acquisition proves
      // any recorded predecessor dead; only reload waives the lastAttempt due check.
      try {
        return await operation(Date.now() + SAVED_FEED_POLICY.budgetMs, 'readwrite', async (_bodies, metadata) => {
          const key = savedFeedKey(identity, projectId);
          const old = await idbRequest<MetaRow | undefined>(metadata.get(key));
          const now = Date.now();
          if (!reload && old && now - old.lastAttempt < SAVED_FEED_POLICY.cadenceMs) return 'not-due' as const;
          const meta: MetaRow = old ?? { key, owner: identity.scope, revision: 0, bodyBytes: 0, members: [], anchor: null, lastAccess: now, lastAttempt: 0, attempt: null, bytes: 0 };
          meta.lastAttempt = now; meta.attempt = receipt;
          return await putMetadata(metadata, meta) ? 'owned' as const : 'unavailable' as const;
        });
      } catch { return 'unavailable'; }
    },
    async settle(identity: FeedCacheIdentity, projectId: string, receipt: string): Promise<void> {
      try {
        await operation(Date.now() + SAVED_FEED_POLICY.budgetMs, 'readwrite', async (_bodies, metadata) => {
          const key = savedFeedKey(identity, projectId);
          const meta = await idbRequest<MetaRow | undefined>(metadata.get(key));
          if (meta?.attempt !== receipt) return;
          meta.attempt = null;
          await putMetadata(metadata, meta);
        });
      } catch { /* retained lastAttempt; native lock still releases on settlement */ }
    },
    async purgeOwner(owner: string): Promise<void> {
      try {
        await operation(Date.now() + SAVED_FEED_POLICY.budgetMs, 'readwrite', async (bodies, metadata) => {
          const rows = await idbRequest<BodyRow[]>(bodies.getAll());
          const metas = await idbRequest<MetaRow[]>(metadata.getAll());
          for (const row of rows) if (row.owner === owner) bodies.delete(row.key);
          for (const meta of metas) if (meta.owner === owner) metadata.delete(meta.key);
        });
      } catch { /* best effort on client-observed auth loss */ }
    },
    close() { connection?.close(); connection = null; },
  };
}

export const savedFeedStore = createSavedFeedStore();

/** Ids per DB-only replied proof request (`GET /api/feeds?cachedPostIds`), the same chunk the cache proof sends. */
const PROOF_CHUNK = 100;

/**
 * A continue-unread anchor that left the list moves to the nearest earlier post still shown (null: the list's top),
 * so the gap and the paging cursor stay valid. `posts` is the full ordered list, `retained` the ids still shown.
 */
export function fallbackBoundary(posts: readonly FeedPost[], retained: ReadonlySet<string>, afterId: string | null): string | null {
  if (afterId === null || retained.has(afterId)) return afterId;
  const index = posts.findIndex((post) => post.id === afterId);
  return posts.slice(0, index).reverse().find((post) => retained.has(post.id))?.id ?? null;
}



export async function provenRepliedPostIds(feedId: string, mode: FeedCacheIdentity['mode'], ids: readonly string[], signal: AbortSignal): Promise<string[]> {
  const replied: string[] = [];
  for (let next = 0; next < ids.length; next += PROOF_CHUNK) {
    const chunk = ids.slice(next, next + PROOF_CHUNK);
    const params = new URLSearchParams({ feedId, mode, includeReplied: 'true', cachedPostIds: chunk.join(',') });
    const proof = await feedsRequest<FeedRepliedProof>(`/api/feeds?${params}`, { method: 'GET', signal });
    if (!Array.isArray(proof.cachedPostIds) || proof.cachedPostIds.length !== chunk.length || proof.cachedPostIds.some((id, index) => id !== chunk[index])
      || !Array.isArray(proof.repliedPostIds) || proof.repliedPostIds.some((id) => !chunk.includes(id))) throw new Error('replied proof mismatch');
    replied.push(...proof.repliedPostIds);
  }
  return replied;
}

/** ALL accepted and pending candidate IDs; never a partial/truncated proof. */
export async function proveSavedFeed(reader: SavedFeedReader, deadline: number, signal: AbortSignal): Promise<SavedFeedReader | null> {
  if (reader.identity.includeReplied) return Date.now() < deadline && !signal.aborted ? reader : null;
  const ids = [...new Set([...reader.posts.map((post) => post.id), ...(reader.pending?.posts.map((post) => post.id) ?? [])])];
  if (!ids.length) return Date.now() < deadline && !signal.aborted ? reader : null;
  const controllers = new Set<AbortController>();
  const answered = new Set<string>();
  let next = 0;
  let failed = false;
  const retirement = Promise.withResolvers<null>();
  const abortAll = () => { failed = true; for (const controller of controllers) controller.abort(); retirement.resolve(null); };
  signal.addEventListener('abort', abortAll, { once: true });
  const timer = setTimeout(abortAll, Math.max(0, deadline - Date.now()));
  try {
    // Four concurrent transports, not four total chunks. All candidates must validate.
    const completed = await Promise.race([retirement.promise, Promise.all(Array.from({ length: Math.min(4, Math.ceil(ids.length / PROOF_CHUNK)) }, async () => {
      while (!failed && next < ids.length && Date.now() < deadline && !signal.aborted) {
        const chunk = ids.slice(next, next + PROOF_CHUNK); next += chunk.length;
        const controller = new AbortController(); controllers.add(controller);
        const params = new URLSearchParams({ feedId: reader.identity.feedId!, mode: reader.identity.mode, includeReplied: 'false', cachedPostIds: chunk.join(',') });
        try {
          const proof = await feedsRequest<FeedRepliedProof>(`/api/feeds?${params}`, { method: 'GET', signal: controller.signal });
          const identity = feedCacheIdentitySchema.safeParse(proof.cacheIdentity);
          if (identity.success && !sameFeedAuthority(identity.data, reader.identity)) throw new FeedsRequestError(409, 'cache_identity_mismatch');
          if (failed || signal.aborted || Date.now() >= deadline || !identity.success || !sameFeedAuthority(identity.data, reader.identity)
            || identity.data.protocol !== reader.identity.protocol || !Array.isArray(proof.cachedPostIds)
            || proof.cachedPostIds.length !== chunk.length || proof.cachedPostIds.some((id, index) => id !== chunk[index])
            || !Array.isArray(proof.repliedPostIds) || proof.repliedPostIds.some((id) => !chunk.includes(id))) throw new Error('cache proof mismatch');
          for (const id of proof.repliedPostIds) answered.add(id);
        } catch (error) { for (const controller of controllers) controller.abort(); failed = true; throw error; }
        finally { controllers.delete(controller); }
      }
    }))]);
    if (completed === null || failed || signal.aborted || next !== ids.length || Date.now() >= deadline) return null;
     
    forgetReplied(reader.projectId, answered);
    const posts = reader.posts.filter((post) => !answered.has(post.id));
    const retained = new Set(posts.map((post) => post.id));
    return { ...reader, posts, walks: reader.walks.map((walk) => ({ ...walk, afterId: fallbackBoundary(reader.posts, retained, walk.afterId) })), pending: reader.pending ? { ...reader.pending, posts: reader.pending.posts.filter((post) => !answered.has(post.id)) } : null };
  } catch (error) {
    if (error instanceof FeedsRequestError && (error.status === 401 || error.status === 403 || error.code === 'cache_identity_mismatch')) throw error;
    return null;
  } finally { clearTimeout(timer); signal.removeEventListener('abort', abortAll); for (const controller of controllers) controller.abort(); }
}

export function readerFromPage(page: FeedPostsResponse, projectId: string): SavedFeedReader {
  const posts = [...new Map(page.posts.map((post) => [post.id, post])).values()];
  return { schema: 1, identity: page.cacheIdentity, projectId, posts,
    walks: page.hasMore ? [{ id: crypto.randomUUID(), visited: posts.map((post) => post.id), afterId: posts.at(-1)?.id ?? null, cursor: page.cursor, hasMore: true, restartPending: false }] : [],
    pending: null, resultsAt: Date.now(), coverage: page.coverage ?? null, memberCount: page.memberCount ?? null };
}

export function pendingFeedMetadata(reader: SavedFeedReader): { ids: string[]; authors: string[]; count: number } | null {
  if (!reader.pending) return null;
  const known = new Set(reader.posts.map((post) => post.id));
  const newest = reader.posts.reduce((time, post) => Math.max(time, Date.parse(post.created_at)), -Infinity);
  const posts = reader.pending.posts.filter((post) => !known.has(post.id) && (reader.identity.mode !== 'latest' || Date.parse(post.created_at) > newest));
  const ids = [...new Set(posts.map((post) => post.id))];
  return { ids, authors: [...new Set(posts.flatMap((post) => post.author.id ?? post.author.username ?? []))], count: ids.length };
}

export function acceptFeedHead(reader: SavedFeedReader, page: FeedPostsResponse): SavedFeedReader {
  const head = [...new Map(page.posts.map((post) => [post.id, post])).values()];
  const freshIds = new Set(head.map((post) => post.id));
  const lastOverlap = reader.posts.reduce((index, post, i) => freshIds.has(post.id) ? i : index, -1);
  let posts = reader.identity.mode === 'top'
    ? [...head, ...reader.posts.slice(lastOverlap + 1).filter((post) => !freshIds.has(post.id))]
    : [...head, ...reader.posts.filter((post) => !freshIds.has(post.id))];
  if (reader.identity.mode === 'latest') posts = posts.sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at));
  const members = new Set(posts.map((post) => post.id));
  const historical = reader.walks.map((walk) => ({ ...walk, afterId: walk.afterId && members.has(walk.afterId) ? walk.afterId : head.at(-1)?.id ?? null }));
  const freshWalk: FeedWalk = { id: crypto.randomUUID(), visited: head.map((post) => post.id), afterId: head.at(-1)?.id ?? null, cursor: page.cursor, hasMore: page.hasMore, restartPending: false };
  return { ...reader, posts, walks: [...(page.hasMore ? [freshWalk] : []), ...historical], pending: null, resultsAt: Date.now(), coverage: page.coverage ?? reader.coverage, memberCount: page.memberCount ?? reader.memberCount };
}

export function appendFeedWalk(reader: SavedFeedReader, page: FeedPostsResponse): SavedFeedReader {
  const walk = reader.walks[0];
  if (!walk) return reader;
  const known = new Set(reader.posts.map((post) => post.id));
  const fresh: FeedPost[] = [];
  for (const post of page.posts) if (!known.has(post.id)) { known.add(post.id); fresh.push(post); }
  const index = walk.afterId === null ? 0 : reader.posts.findIndex((post) => post.id === walk.afterId) + 1;
  let posts = [...reader.posts.slice(0, index), ...fresh, ...reader.posts.slice(index)];
  if (reader.identity.mode === 'latest') posts = posts.sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at));
  const visited = [...new Set([...walk.visited, ...page.posts.map((post) => post.id)])];
  const next: FeedWalk = { ...walk, visited, afterId: fresh.at(-1)?.id ?? walk.afterId, cursor: page.cursor, hasMore: page.hasMore, restartPending: false };
  return { ...reader, posts, walks: page.hasMore ? [next, ...reader.walks.slice(1)] : reader.walks.slice(1), resultsAt: Date.now(), coverage: page.coverage ?? reader.coverage, memberCount: page.memberCount ?? reader.memberCount };
}

export function feedWalkExclusions(walk: FeedWalk): string[] {
  return walk.visited.slice(-EXCLUDE_POST_IDS_MAX);
}
