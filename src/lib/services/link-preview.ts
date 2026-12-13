


import 'server-only';

import { logWarn } from '@/lib/log';
import { compactWhitespace, decodeHtmlEntities, truncateRaw } from './html-text';
import { parseHead } from './site-audit';
import { safeFetch } from './ssrf';
import { createAdminSupabase } from './supabase';

 
export type LinkPreview = {
  url: string;
  title: string | null;
  description: string | null;
  imageUrl: string | null;
  siteName: string | null;
};

/** Read at most this many response bytes; a larger document is not a link preview. */
export const LINK_PREVIEW_MAX_BYTES = 512 * 1024;
/** Whole-request deadline handed to safeFetch (covers redirect hops). */
export const LINK_PREVIEW_TIMEOUT_MS = 5_000;
/** How long a resolved preview stays served from cache. */
export const LINK_PREVIEW_TTL_MS = 7 * 24 * 60 * 60 * 1000;
/** A miss is cached too - for a shorter window, so a transient outage self-heals. */
export const LINK_PREVIEW_MISS_TTL_MS = 6 * 60 * 60 * 1000;
/** Upper bound on the cache key (the table's primary key). */
const MAX_URL_CHARS = 2048;

const TITLE_MAX = 200;
const DESCRIPTION_MAX = 400;
const SITE_NAME_MAX = 100;

const UA = 'Mozilla/5.0 (compatible; PostMineBot/1.0; +https://postmine.tech)';

const HTML_CONTENT_TYPE_RE = /^(text\/html|application\/xhtml\+xml)\b/i;

/** x.com / twitter.com hosts, with the mobile and www prefixes X itself serves. */
const X_HOST_RE = /^(www\.|mobile\.|m\.)?(x|twitter)\.com$/i;
/**
 * Hosts whose bytes ARE the post's media, never a site card. `t.co` is deliberately NOT here: it
 * is a shortener, and the canonical case (a t.co that expands to twillot.com) must still preview.
 * A t.co that redirects INTO x.com media is caught by the post-redirect check in the resolver.
 */
const X_MEDIA_HOST_RE = /^(pic\.twitter\.com|pbs\.twimg\.com|video\.twimg\.com)$/i;
/** `/<handle>/status/<id>`, `/i/status/<id>`, and their `/photo/N` `/video/N` sub-paths. */
const X_STATUS_PATH_RE = /^\/(?:i\/)?[^/]+\/status(?:es)?\/\d+/i;
const X_MEDIA_PATH_RE = /\/(photo|video)\/\d+\/?$/i;

/**
 * Canonical cache key for a link: http(s) only, fragment dropped, everything else preserved
 * (a path and query select the page whose metadata we store). Returns null for anything that
 * is not a bounded public http(s) URL - that is also the API's validation verdict.
 */
export function normalizeLinkUrl(raw: string | null | undefined): string | null {
  const value = raw?.trim();
  if (!value || value.length > MAX_URL_CHARS) return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  if (!url.hostname) return null;
  url.hash = '';
  const normalized = url.toString();
  return normalized.length > MAX_URL_CHARS ? null : normalized;
}



export function isXMediaUrl(normalizedUrl: string): boolean {
  let url: URL;
  try {
    url = new URL(normalizedUrl);
  } catch {
    return false;
  }
  if (X_MEDIA_HOST_RE.test(url.hostname)) return true;
  if (!X_HOST_RE.test(url.hostname)) return false;
  return X_STATUS_PATH_RE.test(url.pathname) || X_MEDIA_PATH_RE.test(url.pathname);
}

function hostForLog(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return 'unparseable';
  }
}

function cleanText(raw: string | null | undefined, max: number): string | null {
  if (raw === null || raw === undefined) return null;
  const text = compactWhitespace(decodeHtmlEntities(raw));
  return text ? truncateRaw(text, max) : null;
}

/**
 * An image URL is handed to the BROWSER as-is; we never fetch or proxy its bytes. It still has
 * to be an absolute http(s) URL, so a `javascript:` or `data:` value can never reach an <img>.
 */
function absoluteImageUrl(raw: string | null, baseUrl: string): string | null {
  const value = raw?.trim();
  if (!value) return null;
  try {
    const resolved = new URL(decodeHtmlEntities(value), baseUrl);
    if (resolved.protocol !== 'http:' && resolved.protocol !== 'https:') return null;
    const href = resolved.toString();
    return href.length > MAX_URL_CHARS ? null : href;
  } catch {
    return null;
  }
}

/** Read the body under the byte cap. Returns null when the document is larger than the cap. */
async function readCappedText(response: Response): Promise<string | null> {
  const declared = Number(response.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > LINK_PREVIEW_MAX_BYTES) {
    await response.body?.cancel().catch(() => {});
    return null;
  }
  if (!response.body) {
    const text = await response.text();
    return new TextEncoder().encode(text).length > LINK_PREVIEW_MAX_BYTES ? null : text;
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    total += value.byteLength;
    if (total > LINK_PREVIEW_MAX_BYTES) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder('utf-8').decode(merged);
}



export async function resolveLinkPreview(rawUrl: string): Promise<LinkPreview | null> {
  const url = normalizeLinkUrl(rawUrl);
  if (!url) return null;
  if (isXMediaUrl(url)) return null;

  let html: string | null;
  try {
    const response = await safeFetch(url, {
      headers: { accept: 'text/html,application/xhtml+xml', 'user-agent': UA },
      signal: AbortSignal.timeout(LINK_PREVIEW_TIMEOUT_MS),
      cache: 'no-store',
    });
     
    // still the post's own media, so the destination is re-checked, not just the requested URL.
    if (response.url && isXMediaUrl(response.url)) {
      await response.body?.cancel().catch(() => {});
      return null;
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      logWarn('link-preview', 'unavailable', { host: hostForLog(url), reason: 'http_error', status: response.status });
      return null;
    }
    if (!HTML_CONTENT_TYPE_RE.test(response.headers.get('content-type') ?? '')) {
      await response.body?.cancel().catch(() => {});
      logWarn('link-preview', 'unavailable', { host: hostForLog(url), reason: 'not_html' });
      return null;
    }
    html = await readCappedText(response);
    if (html === null) {
      logWarn('link-preview', 'unavailable', { host: hostForLog(url), reason: 'oversize' });
      return null;
    }
  } catch {
    // SsrfBlockedError, a transport failure and the abort deadline degrade identically: the
    // reason is categorical, the upstream error text never leaves this module.
    logWarn('link-preview', 'unavailable', { host: hostForLog(url), reason: 'fetch_failed' });
    return null;
  }

  const head = parseHead(html);
  // Keys always carry an `og:`/`twitter:` prefix (parseHead's own filter), so a plain record is
  // safe; first occurrence wins, exactly like a browser reading the first matching meta tag.
  const og: Record<string, string | null> = {};
  for (const tag of head.socialTags) {
    const key = tag.property.toLowerCase();
    if (!(key in og)) og[key] = tag.content;
  }

  // `<title>` is the documented fallback for a page without og:title; parseHead does not carry it.
  const title = cleanText(og['og:title'], TITLE_MAX)
    ?? cleanText(/<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1], TITLE_MAX);
  const description = cleanText(og['og:description'], DESCRIPTION_MAX)
    ?? cleanText(head.metaDescription, DESCRIPTION_MAX);
  const imageUrl = absoluteImageUrl(og['og:image'] ?? null, url);
  const siteName = cleanText(og['og:site_name'], SITE_NAME_MAX);

  if (!title && !description && !imageUrl && !siteName) return null;
  return { url, title, description, imageUrl, siteName };
}

type LinkPreviewRow = { preview: LinkPreview | null };



export async function getLinkPreview(rawUrl: string): Promise<LinkPreview | null> {
  const url = normalizeLinkUrl(rawUrl);
  if (!url) return null;
  if (isXMediaUrl(url)) return null;

  const admin = createAdminSupabase();
  const nowIso = new Date().toISOString();
  const cached = await admin
    .from('link_previews')
    .select('preview')
    .eq('url_normalized', url)
    .gt('expires_at', nowIso)
    .maybeSingle();
  if (cached.error) {
    logWarn('link-preview', 'cache_read_failed', { host: hostForLog(url), code: cached.error.code ?? null });
  } else if (cached.data) {
    return (cached.data as LinkPreviewRow).preview ?? null;
  }

  const preview = await resolveLinkPreview(url);
  const fetchedAt = Date.now();
  const ttlMs = preview ? LINK_PREVIEW_TTL_MS : LINK_PREVIEW_MISS_TTL_MS;
  const written = await admin.from('link_previews').upsert(
    {
      url_normalized: url,
      preview,
      fetched_at: new Date(fetchedAt).toISOString(),
      expires_at: new Date(fetchedAt + ttlMs).toISOString(),
    },
    { onConflict: 'url_normalized' },
  );
  if (written.error) {
    logWarn('link-preview', 'cache_write_failed', { host: hostForLog(url), code: written.error.code ?? null });
  }
  return preview;
}



export async function hasCachedPreviewImage(imageUrl: string): Promise<boolean> {
  const admin = createAdminSupabase();
  const row = await admin
    .from('link_previews')
    .select('url_normalized')
    .eq('preview->>imageUrl', imageUrl)
    .gt('expires_at', new Date().toISOString())
    .limit(1)
    .maybeSingle();
  if (row.error) {
    logWarn('link-preview', 'image_allowlist_read_failed', { host: hostForLog(imageUrl), code: row.error.code ?? null });
    return false;
  }
  return row.data !== null;
}
