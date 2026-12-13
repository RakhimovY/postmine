import 'server-only';
import type sharp from 'sharp';
import { createHash } from 'node:crypto';
import { POST_IMAGE_BYTES, POST_IMAGE_PIXELS } from '@/lib/post-images';

export class PostImageError extends Error {
  constructor(public readonly code: string) { super(code); }
}

type SharpFactory = typeof sharp;
let sharpFactory: Promise<SharpFactory> | undefined;

async function loadSharp(): Promise<SharpFactory> {
  try {
    return await (sharpFactory ??= import('sharp').then(({ default: sharp }) => sharp));
  } catch {
    throw new PostImageError('image_decoder_unavailable');
  }
}

function inputFormat(bytes: Buffer): 'jpeg' | 'png' | 'webp' | 'heif' {
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'jpeg';
  if (bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return 'png';
  if (bytes.length >= 12 && bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP') return 'webp';
  if (bytes.length >= 16 && bytes.toString('ascii', 4, 8) === 'ftyp') {
    const boxSize = bytes.readUInt32BE(0);
    if (boxSize < 16 || boxSize > bytes.length || boxSize % 4 !== 0) throw new PostImageError('image_invalid');
    const brands = [bytes.toString('ascii', 8, 12)];
    for (let offset = 16; offset < boxSize; offset += 4) brands.push(bytes.toString('ascii', offset, offset + 4));
    if (brands.some((brand) => brand === 'hevc' || brand === 'hevx')) throw new PostImageError('image_animated');
    if (brands.some((brand) => brand === 'heic' || brand === 'heix')) return 'heif';
  }
  throw new PostImageError('image_unsupported');
}

/** libvips does not expose APNG frames as pages on every build. Inspect chunk boundaries, not substring matches. */
function rejectAnimation(bytes: Buffer, format: string) {
  if (format === 'png') {
    for (let offset = 8; offset + 12 <= bytes.length;) {
      const size = bytes.readUInt32BE(offset);
      if (size > bytes.length - offset - 12) throw new PostImageError('image_invalid');
      const type = bytes.toString('ascii', offset + 4, offset + 8);
      if (type === 'acTL' || type === 'fcTL' || type === 'fdAT') throw new PostImageError('image_animated');
      offset += size + 12;
      if (type === 'IEND') break;
    }
  }
  if (format === 'webp') {
    for (let offset = 12; offset + 8 <= bytes.length;) {
      const size = bytes.readUInt32LE(offset + 4);
      if (size > bytes.length - offset - 8) throw new PostImageError('image_invalid');
      const type = bytes.toString('ascii', offset, offset + 4);
      if (type === 'ANIM' || type === 'ANMF' || (type === 'VP8X' && size > 0 && (bytes[offset + 8] & 2) !== 0)) throw new PostImageError('image_animated');
      offset += 8 + size + (size & 1);
    }
  }
  if (format === 'jpeg') {
    // MPO stores the MPF index in an APP2 segment. Reject before JPEG's first-image decoder can hide it.
    for (let offset = 2; offset + 4 <= bytes.length;) {
      if (bytes[offset] !== 0xff) break;
      const marker = bytes[offset + 1];
      if (marker === 0xda || marker === 0xd9) break;
      if (marker === 0xff) { offset++; continue; }
      if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { offset += 2; continue; }
      const size = bytes.readUInt16BE(offset + 2);
      if (size < 2 || offset + size + 2 > bytes.length) throw new PostImageError('image_invalid');
      if (marker === 0xe2 && bytes.toString('ascii', offset + 4, offset + 8) === 'MPF\0') throw new PostImageError('image_animated');
      offset += size + 2;
    }
  }
}

/** HEIC succeeds only through the installed real HEVC decoder; unsupported builds return a picker-safe error.
 * Decoder contract: https://sharp.pixelplumbing.com/api-constructor/ and /api-input/ (2026-09-06).
 * A full decode/encode, not metadata alone, is the ready boundary. Orientation is applied without resize/crop.
 */
export async function normalizePostImage(bytes: Buffer, declaredMime: string) {
  if (!bytes.length) throw new PostImageError('image_invalid');
  if (bytes.length > POST_IMAGE_BYTES) throw new PostImageError('image_too_large');
  const format = inputFormat(bytes);
  const outputFormat = format === 'heif' ? 'webp' : format;
  const mime = `image/${outputFormat}` as 'image/jpeg' | 'image/png' | 'image/webp';
  if (format === 'heif' ? !['image/heic', 'image/heif'].includes(declaredMime) : declaredMime !== mime) throw new PostImageError('image_mime');
  rejectAnimation(bytes, format);
  try {
    const sharp = await loadSharp();
    const image = sharp(bytes, { failOn: 'warning', limitInputPixels: POST_IMAGE_PIXELS, animated: true });
    const metadata = await image.metadata();
    if (metadata.format !== format) throw new PostImageError('image_mime');
    if (format === 'heif' && metadata.compression !== 'hevc') throw new PostImageError('image_mime');
    if ((metadata.pages ?? 1) !== 1 || metadata.delay || metadata.loop !== undefined) throw new PostImageError('image_animated');
    if (!metadata.width || !metadata.height || metadata.width * metadata.height > POST_IMAGE_PIXELS) throw new PostImageError('image_pixels');
    // Preserve transparency and all pixels. No quality/size fallback silently changes the accepted composition.
    const normalized = await image.autoOrient().toFormat(outputFormat).toBuffer({ resolveWithObject: true });
    if (normalized.data.length > POST_IMAGE_BYTES) throw new PostImageError('image_too_large');
    if (normalized.info.width * normalized.info.height > POST_IMAGE_PIXELS) throw new PostImageError('image_pixels');
    return { data: normalized.data, mime, bytes: normalized.data.length, width: normalized.info.width, height: normalized.info.height, sha256: createHash('sha256').update(normalized.data).digest('hex') };
  } catch (error) {
    if (error instanceof PostImageError) throw error;
    if (error instanceof Error && /pixel limit/i.test(error.message)) throw new PostImageError('image_pixels');
    if (format === 'heif') throw new PostImageError('image_unsupported');
    throw new PostImageError('image_invalid');
  }
}
