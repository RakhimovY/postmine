


import { hasCachedPreviewImage, normalizeLinkUrl, LINK_PREVIEW_MAX_BYTES, LINK_PREVIEW_TIMEOUT_MS } from '@/lib/services/link-preview';
import { safeFetch } from '@/lib/services/ssrf';
import { resolveServerAuth } from '@/lib/services/supabase-server';
import { logError } from '@/lib/log';

const NO_STORE = { 'Cache-Control': 'private, no-store' };

/**
 * Raster types only, and an explicit list rather than `image/*`: `image/svg+xml` would run
 * script in OUR origin, and a bare `image/*` prefix test would let it through.
 */
const ALLOWED_IMAGE_TYPE_RE = /^image\/(png|jpeg|gif|webp|avif)\b/i;

/**
 * The resolver's own discipline, reused rather than re-chosen: the SAME 512 KiB cap and 5s
 * deadline, the declared length checked first and then the stream itself, so a lying
 * Content-Length cannot get past it. A thumbnail over the cap is refused like any other failure,
 * and the card shows its text-only site card instead of a broken frame.
 */
/** Read the body under that cap. Returns null once the stream exceeds it. */
async function readCappedBytes(response: Response): Promise<Uint8Array<ArrayBuffer> | null> {
  const declared = Number(response.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > LINK_PREVIEW_MAX_BYTES) {
    await response.body?.cancel().catch(() => {});
    return null;
  }
  const reader = response.body?.getReader();
  if (!reader) return null;

  const chunks: Uint8Array[] = [];
  let size = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > LINK_PREVIEW_MAX_BYTES) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }

  const bytes = new Uint8Array(new ArrayBuffer(size));
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

export async function GET(request: Request) {
  const { user } = await resolveServerAuth();
  if (!user) return Response.json({ error: 'unauthorized' }, { status: 401, headers: NO_STORE });

  const url = normalizeLinkUrl(new URL(request.url).searchParams.get('url'));
  if (!url) {
    return Response.json(
      { error: 'invalid_url', message: 'A public http(s) link is required.' },
      { status: 400, headers: NO_STORE },
    );
  }

  // The allowlist gate, BEFORE any network access: an address no preview ever produced is simply
  // not something this route can reach.
  if (!await hasCachedPreviewImage(url)) {
    return Response.json({ error: 'not_previewed' }, { status: 404, headers: NO_STORE });
  }

  let response: Response;
  try {
    response = await safeFetch(url, {
      headers: { accept: 'image/png,image/jpeg,image/gif,image/webp,image/avif' },
      signal: AbortSignal.timeout(LINK_PREVIEW_TIMEOUT_MS),
      cache: 'no-store',
    });
  } catch (error) {
    // A guard refusal, a transport failure and the deadline are the same categorical answer; the
    // card falls back to its text-only site card either way. The cause is logged, never returned.
    logError('link-preview-image', 'fetch_failed', error);
    return Response.json({ error: 'image_unavailable' }, { status: 502, headers: NO_STORE });
  }

  const contentType = response.headers.get('content-type') ?? '';
  if (!response.ok || !ALLOWED_IMAGE_TYPE_RE.test(contentType)) {
    await response.body?.cancel().catch(() => {});
    return Response.json({ error: 'image_unavailable' }, { status: 502, headers: NO_STORE });
  }

  const bytes = await readCappedBytes(response).catch(() => null);
  if (!bytes) return Response.json({ error: 'image_unavailable' }, { status: 502, headers: NO_STORE });

  return new Response(bytes, {
    headers: {
      'Content-Type': contentType,
      'Content-Length': String(bytes.byteLength),
      // Public page metadata behind an authenticated route: cacheable per client, never shared.
      'Cache-Control': 'private, max-age=3600',
      'X-Content-Type-Options': 'nosniff',
    },
  });
}
