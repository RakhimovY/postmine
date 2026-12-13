'use client';




import { useEffect, useSyncExternalStore } from 'react';

import type { SourceLinkPreview, SourceTextEntity } from '@/lib/replies/display-text';

/** x.com / twitter.com, with the prefixes X itself serves. */
const X_HOST_RE = /^(www\.|mobile\.|m\.)?(x|twitter)\.com$/i;
/** Hosts whose bytes ARE post media, never a site card. `t.co` is a shortener and stays eligible. */
const X_MEDIA_HOST_RE = /^(pic\.twitter\.com|pbs\.twimg\.com|video\.twimg\.com)$/i;
/** `/<handle>/status/<id>` and `/i/status/<id>`, which covers their `/photo/N` `/video/N` children. */
const X_STATUS_PATH_RE = /^\/(?:i\/)?[^/]+\/status(?:es)?\/\d+/i;
/** A `/photo/N` `/video/N` tail under any other x.com path, the service's second media arm. */
const X_MEDIA_PATH_RE = /\/(photo|video)\/\d+\/?$/i;



export function isPreviewableLinkUrl(raw: string | null | undefined): boolean {
  if (!raw) return false;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return false;
  if (X_MEDIA_HOST_RE.test(url.hostname)) return false;
  if (!X_HOST_RE.test(url.hostname)) return true;
  return !X_STATUS_PATH_RE.test(url.pathname) && !X_MEDIA_PATH_RE.test(url.pathname);
}

/**
 * The FIRST entity of a post that can carry a site card, in stored order - the same order the
 * text renders, so the preview belongs to the link the reader meets first. Returns the expanded
 * destination (never the t.co), which is also the cache key the API normalises.
 */
export function previewableEntityUrl(
  urlEntities: readonly SourceTextEntity[] | null | undefined,
): string | null {
  for (const entity of urlEntities ?? []) {
    if (isPreviewableLinkUrl(entity?.expandedUrl)) return entity.expandedUrl;
  }
  return null;
}

/** Settled answers for this session, misses included: the "one request per URL" memo. */
const settled = new Map<string, SourceLinkPreview | null>();

type PendingRequest = {
  controller: AbortController;
  subscribers: number;
};
const pending = new Map<string, PendingRequest>();

/** The mounted readers of the memo; a settlement wakes exactly them. */
const listeners = new Set<() => void>();

function subscribeSettled(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

async function fetchPreview(url: string, signal: AbortSignal): Promise<SourceLinkPreview | null> {
  const response = await fetch(`/api/link-preview?url=${encodeURIComponent(url)}`, {
    signal,
    headers: { accept: 'application/json' },
  });
  // 401 (signed out), 400 (refused URL) and 503 (cache down) are all "no preview", never a throw.
  if (!response.ok) return null;
  const body = await response.json() as { preview?: SourceLinkPreview | null } | null;
  return body?.preview ?? null;
}

function startRequest(url: string): PendingRequest {
  const controller = new AbortController();
  const entry: PendingRequest = { controller, subscribers: 0 };
  pending.set(url, entry);
  void fetchPreview(url, controller.signal).then(
    (preview) => {
      if (pending.get(url) !== entry) return;
      settled.set(url, preview);
      pending.delete(url);
      // The only observable change of this store: every reader re-reads the memo on settle.
      for (const listener of listeners) listener();
    },
    () => {
      if (pending.get(url) !== entry) return;
      // An abort is not an answer: leave the cache empty so a later card resolves the URL.
      if (!controller.signal.aborted) settled.set(url, null);
      pending.delete(url);
    },
  );
  return entry;
}

/**
 * Resolves `url` to its preview, or null while unresolved and for every negative answer. Pass
 * null to resolve nothing at all - a card with no eligible entity must make no request.
 *
 * The answer lives in the module memo, never in component state: `useSyncExternalStore` reads the
 * cache during render, so a URL another card already settled paints its preview on the FIRST
 * frame, and a fresh settlement re-reads it. That is also what keeps the effect free of the
 * synchronous set-state (and the cascading render it causes) React forbids; the effect now only
 * owns the request lifetime - join the shared one, count this card, and abort it when the last
 * subscriber unmounts.
 */
export function useLinkPreview(url: string | null): SourceLinkPreview | null {
  const preview = useSyncExternalStore(
    subscribeSettled,
    () => (url ? settled.get(url) ?? null : null),
    () => null,
  );

  useEffect(() => {
    if (!url || settled.has(url)) return;
    const entry = pending.get(url) ?? startRequest(url);
    entry.subscribers += 1;
    return () => {
      entry.subscribers -= 1;
      if (entry.subscribers <= 0 && pending.get(url) === entry) {
        pending.delete(url);
        entry.controller.abort();
      }
    };
  }, [url]);

  return preview;
}



export function useLinkPreviewPending(url: string | null): boolean {
  return useSyncExternalStore(
    subscribeSettled,
    () => !!url && !settled.has(url),
    () => false,
  );
}
