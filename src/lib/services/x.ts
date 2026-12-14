


import { randomUUID } from 'node:crypto';
import { xGateway } from '@/lib/x-gateway';
import type { XScope } from '@/lib/x-gateway/ledger';
import type { OfficialResult } from '@/lib/x-gateway/official';
import { PublishError } from '@/lib/platforms/types';
import { logEvent, logWarn, truncate } from '@/lib/log';
import { assertXSendEnabled, isSimulatedXPostId, mayCreateXContent, SIMULATED_X_ID_PREFIX } from './x-publish-mode';
import { downloadKlipyGif, isKlipyGifUrl } from './klipy-media';

export interface XCredentials {
  accessToken: string;
  refreshToken?: string;
}

export interface XCreatePostArgs {
  text: string;
  media_ids?: string[];
  reply_to?: string;
   
  poll?: { options: string[]; duration_minutes: number };
   
  paid_partnership?: boolean;
  made_with_ai?: boolean;
}

/** Preserve successful receipts; only a refused/unavailable gateway is transient. */
function receipt<T>(result: OfficialResult<T>): T {
  if (result.ok) return result.value;
  if (result.error) throw result.error;
  throw new PublishError('transient', 'x_5xx', 'X is temporarily unavailable.');
}

// ─── Deterministic fake mode (ADAPTERS_FAKE=1) ────────────────────────────────
// Snowflake-shaped ids (19-20 digits) built from a small counter + a fixed prefix,
// kept as strings so we never exceed Number's safe-integer range (real X ids are
// 64-bit and must be treated as strings everywhere).
let fakeMediaSeq = 0;
let fakePostSeq = 0;






// ─── Error mapping ────────────────────────────────────────────────────────────

interface XErrorLike {
  code?: number; // HTTP status from the official SDK error.
  rateLimit?: { reset?: number }; // epoch seconds when the window resets
  headers?: Record<string, string | string[] | undefined>;
  data?: { detail?: string; errors?: Array<{ message?: string; detail?: string }> };
  message?: string;
}

function retryAfterFrom(err: XErrorLike): number | undefined {
  // Prefer the parsed rateLimit.reset (epoch seconds) → seconds-from-now.
  const reset = err.rateLimit?.reset;
  if (typeof reset === 'number' && reset > 0) {
    const delta = Math.ceil(reset - Date.now() / 1000);
    return delta > 0 ? delta : 0;
  }
  // Fall back to the raw x-rate-limit-reset / retry-after header.
  const headers = err.headers ?? {};
  const raw =
    headers['x-rate-limit-reset'] ?? headers['retry-after'];
  const val = Array.isArray(raw) ? raw[0] : raw;
  if (typeof val === 'string' && val.length > 0) {
    const num = Number(val);
    if (Number.isFinite(num)) {
      // x-rate-limit-reset is an epoch; retry-after is seconds. Heuristic: a value
      // far in the future (> now) is an epoch, otherwise treat as delta seconds.
      if (num > Date.now() / 1000) {
        return Math.ceil(num - Date.now() / 1000);
      }
      return num;
    }
  }
  return undefined;
}

function detailText(err: XErrorLike): string {
  const parts: string[] = [];
  if (err.data?.detail) parts.push(err.data.detail);
  for (const e of err.data?.errors ?? []) {
    if (e.detail) parts.push(e.detail);
    if (e.message) parts.push(e.message);
  }
  if (err.message) parts.push(err.message);
  return parts.join(' ').toLowerCase();
}

export function mapXError(err: unknown): PublishError {
  const e = err as XErrorLike;
  const status = typeof e?.code === 'number' ? e.code : undefined;
  const detail = detailText(e);
  const message = e?.data?.detail ?? e?.message ?? 'x request failed';

  if (status === 429) {
    return new PublishError('transient', 'x_rate_limited', message, retryAfterFrom(e));
  }
  // Duplicate content (403 with 'duplicate' in the detail) is a permanent error:
  // re-sending the same text within ~30 min is rejected; retry must change content
  // or resume a chain (never re-send a published segment).
  if (status === 403 && detail.includes('duplicate')) {
    return new PublishError('permanent', 'x_duplicate', message);
  }
  if (status === 401 || status === 403) {
    return new PublishError('auth', 'x_auth', message);
  }
  if (typeof status === 'number' && status >= 500) {
    return new PublishError('transient', 'x_5xx', message);
  }
  if (typeof status === 'number' && status >= 400) {
    return new PublishError('permanent', 'x_bad_request', message);
  }
  // No HTTP status (network / unknown) → transient so the auto-retry path applies.
  return new PublishError('transient', 'x_5xx', message);
}

// ─── Media upload ─────────────────────────────────────────────────────────────

function mimeFromContentType(ct: string | null): 'image/jpeg' | 'image/png' | 'image/webp' | 'image/gif' {
  switch (ct) {
    case 'image/png': return 'image/png';
    case 'image/gif': return 'image/gif';
    case 'image/webp': return 'image/webp';
    default: return 'image/jpeg';
  }
}

/**
 * Fetch the public media URL bytes (or accept a Buffer directly) and upload to X,
 * returning the media_id string. Uploads are NOT publish steps - they are idempotent
 * prep performed before the first post-creating step (see adapter docs). A re-run
 * re-uploads (cheap, no message id is consumed) and X tolerates duplicate uploads.
 */
export async function xUploadMedia(
  creds: XCredentials,
  source: string | Buffer,
  options: { mime: 'image/jpeg' | 'image/png' | 'image/webp'; alt: string } | undefined,
  scope: XScope,
): Promise<string> {
  assertXSendEnabled();
  if (process.env.ADAPTERS_FAKE === '1') {
    fakeMediaSeq += 1;
    return `7${String(fakeMediaSeq).padStart(18, '0')}`;
  }
  if (!mayCreateXContent()) {
    logEvent('x-api', 'publish_faked', { x_publish: 'faked', op: 'uploadMedia' });
    return `${SIMULATED_X_ID_PREFIX}media-${randomUUID()}`;
  }

  let buffer: Buffer;
  let mimeType: 'image/jpeg' | 'image/png' | 'image/webp' | 'image/gif' = 'image/jpeg';
  if (Buffer.isBuffer(source)) {
    buffer = source;
    if (options) mimeType = mimeFromContentType(options.mime);
  } else {
    const res = await fetch(source);
    if (!res.ok) {
      throw new PublishError('transient', 'x_5xx', `media fetch failed ${res.status}`);
    }
    mimeType = mimeFromContentType(res.headers.get('content-type'));
    buffer = Buffer.from(await res.arrayBuffer());
  }

  try {
    const mediaId = receipt(await xGateway.uploadMedia({ accessToken: creds.accessToken, bytes: buffer, mime: mimeType, scope }));
    if (options?.alt) {
      if ([...options.alt].length > 1000) throw new PublishError('permanent', 'image_alt', 'Image description exceeds 1000 characters.');
      const metadata = receipt(await xGateway.setMediaMetadata({ accessToken: creds.accessToken, mediaId, alt: options.alt, scope }));
      if (metadata.errors?.length || metadata.data?.id !== mediaId) throw new PublishError('permanent', 'image_metadata_failed', 'Image metadata could not be saved.');
    }
    return mediaId;
  } catch (err) {
    const mapped = mapXError(err);
    logWarn('x-api', 'error', { op: 'uploadMedia', code: mapped.code, error: truncate(mapped.message, 200) });
    throw mapped;
  }
}

// ─── Post creation ────────────────────────────────────────────────────────────

/**
 * Create a single post (tweet). `reply_to` threads this post under a prior post id
 * (chain segments + first comment). Returns the new post id.
 */
export async function xCreatePost(
  creds: XCredentials,
  args: XCreatePostArgs,
  scope: XScope,
): Promise<{ id: string }> {
  assertXSendEnabled();
  if (process.env.ADAPTERS_FAKE === '1') {
    fakePostSeq += 1;
    return { id: `18${String(fakePostSeq).padStart(17, '0')}` };
  }
  if (!mayCreateXContent()) {
    logEvent('x-api', 'publish_faked', { x_publish: 'faked', op: 'tweet', isReply: Boolean(args.reply_to) });
    return { id: `${SIMULATED_X_ID_PREFIX}${randomUUID()}` };
  }

  try {
    return receipt(await xGateway.createTweet({ accessToken: creds.accessToken, args, scope }));
  } catch (err) {
    const mapped = mapXError(err);
    logWarn('x-api', 'error', {
      op: 'tweet',
      code: mapped.code,
      isReply: Boolean(args.reply_to),
      error: truncate(mapped.message, 200),
    });
    throw mapped;
  }
}

 

/**
 * Download the selected KLIPY GIF server-side and upload it through the X chunked upload with
 * `media_category: tweet_gif`, waiting for processing. Download refusals keep their named
 * PublishError; a processing failure is `gif_processing_failed`. Nothing is posted here.
 */
export async function xUploadGif(creds: XCredentials, url: string, scope: XScope): Promise<string> {
  assertXSendEnabled();
  if (process.env.ADAPTERS_FAKE === '1') {
    if (!isKlipyGifUrl(url)) throw new PublishError('permanent', 'gif_source_refused', 'The GIF source is not allowed.');
    fakeMediaSeq += 1;
    return `7${String(fakeMediaSeq).padStart(18, '0')}`;
  }
  if (!mayCreateXContent()) {
     
    if (!isKlipyGifUrl(url)) throw new PublishError('permanent', 'gif_source_refused', 'The GIF source is not allowed.');
    logEvent('x-api', 'publish_faked', { x_publish: 'faked', op: 'uploadGif' });
    return `${SIMULATED_X_ID_PREFIX}media-${randomUUID()}`;
  }
  const bytes = await downloadKlipyGif(url);
  try {
    return receipt(await xGateway.uploadMedia({ accessToken: creds.accessToken, bytes, mime: 'image/gif', gif: true, scope }));
  } catch (err) {
    if (err instanceof PublishError) throw err;
    // The official SDK rejects a failed STATUS poll with a plain Error (no HTTP status).
    const mapped = typeof (err as XErrorLike)?.code === 'number'
      ? mapXError(err)
      : new PublishError('permanent', 'gif_processing_failed', 'X could not process the GIF.');
    logWarn('x-api', 'error', { op: 'uploadGif', code: mapped.code, error: truncate(mapped.message, 200) });
    throw mapped;
  }
}

 



export async function deleteXPost(creds: XCredentials, remoteId: string, scope: XScope): Promise<void> {
  if (process.env.ADAPTERS_FAKE === '1') {
    return;
  }
  if (process.env.VERCEL_ENV !== 'production' || !mayCreateXContent()) {
    if (!isSimulatedXPostId(remoteId)) {
      throw new PublishError('permanent', 'x_delete_disabled_outside_production', 'Deleting a real X post is disabled outside production.');
    }
    logEvent('x-api', 'publish_faked', { x_publish: 'faked', op: 'deleteTweet' });
    return;
  }
  let deleted: boolean | undefined;
  try {
    deleted = receipt(await xGateway.deleteTweet({ accessToken: creds.accessToken, id: remoteId, scope }));
  } catch (err) {
    if ((err as XErrorLike)?.code === 404) return;
    const mapped = mapXError(err);
    logWarn('x-api', 'error', { op: 'deleteTweet', code: mapped.code, error: truncate(mapped.message, 200) });
    throw mapped;
  }
  if (deleted !== true) throw new PublishError('permanent', 'x_delete_failed', 'X did not confirm the deletion.');
}
