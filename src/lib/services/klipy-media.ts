


import { PublishError } from '@/lib/platforms/types';
import { isKlipyMediaUrl, klipyMediaUrl } from '@/lib/klipy-hosts';

/** X `tweet_gif` upload cap (https://docs.x.com/x-api/media/quickstart/media-upload-chunked). */
export const KLIPY_GIF_MAX_BYTES = 15 * 1024 * 1024;
const MAX_REDIRECTS = 3;

/** Whether a frozen GIF url is fetchable at all (the adapter validates with the same shared rule). */
export const isKlipyGifUrl = isKlipyMediaUrl;

const refused = (message: string) => new PublishError('permanent', 'gif_source_refused', message);
const tooLarge = () => new PublishError('permanent', 'gif_too_large', 'The GIF is larger than 15 MB.');

async function readCapped(res: Response): Promise<Buffer> {
  const declared = Number(res.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > KLIPY_GIF_MAX_BYTES) throw tooLarge();
  if (!res.body) return Buffer.alloc(0);
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    let chunk: ReadableStreamReadResult<Uint8Array>;
    try {
      chunk = await reader.read();
    } catch {
      // A body stream that breaks mid-read is a network failure, never an unknown error.
      throw new PublishError('transient', 'gif_download_failed', 'The GIF could not be downloaded.');
    }
    const { done, value } = chunk;
    if (done) break;
    total += value.byteLength;
    if (total > KLIPY_GIF_MAX_BYTES) {
      await reader.cancel().catch(() => undefined);
      throw tooLarge();
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks, total);
}

function isGifBytes(bytes: Buffer): boolean {
  const magic = bytes.subarray(0, 6).toString('latin1');
  return magic === 'GIF87a' || magic === 'GIF89a';
}

/** Download the selected KLIPY GIF bytes under the fences above. */
export async function downloadKlipyGif(raw: string): Promise<Buffer> {
  const first = klipyMediaUrl(raw);
  if (!first) throw refused('The GIF source is not allowed.');
  let url: URL = first;
  for (let hop = 0; ; hop++) {
    let res: Response;
    try {
      res = await fetch(url, { redirect: 'manual' });
    } catch {
      throw new PublishError('transient', 'gif_download_failed', 'The GIF could not be downloaded.');
    }
    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get('location');
      const next: URL | null = location ? klipyMediaUrl(location, url) : null;
      if (!next || hop >= MAX_REDIRECTS) throw refused('The GIF source redirected to a host that is not allowed.');
      url = next;
      continue;
    }
    if (!res.ok) {
      throw new PublishError(res.status >= 500 ? 'transient' : 'permanent', 'gif_download_failed', `The GIF could not be downloaded (${res.status}).`);
    }
    const contentType = (res.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase();
    if (contentType !== 'image/gif') throw new PublishError('permanent', 'gif_invalid_type', 'The selected file is not a GIF.');
    const bytes = await readCapped(res);
    if (!isGifBytes(bytes)) throw new PublishError('permanent', 'gif_invalid_type', 'The selected file is not a GIF.');
    return bytes;
  }
}
