


export type CropRatio = 'original' | 'free' | '1:1' | '16:9' | '4:5';
export const CROP_RATIOS: readonly CropRatio[] = ['original', 'free', '1:1', '16:9', '4:5'];
export type CropRect = { x: number; y: number; width: number; height: number };
export type CropHandle = 'n' | 's' | 'e' | 'w' | 'ne' | 'nw' | 'se' | 'sw';
export const CROP_HANDLES: readonly CropHandle[] = ['nw', 'n', 'ne', 'e', 'se', 's', 'sw', 'w'];

/** The smallest edge a free crop may shrink to, in natural pixels. */
const MIN_EDGE = 16;

function gcd(a: number, b: number): number {
  return b === 0 ? a : gcd(b, a % b);
}

/** The reduced integer units of a locked ratio, or null for Free. Original keeps the image's own aspect. */
export function ratioUnits(ratio: CropRatio, imageWidth: number, imageHeight: number): [number, number] | null {
  switch (ratio) {
    case 'free': return null;
    case '1:1': return [1, 1];
    case '16:9': return [16, 9];
    case '4:5': return [4, 5];
    case 'original': {
      const divisor = gcd(imageWidth, imageHeight);
      return [imageWidth / divisor, imageHeight / divisor];
    }
  }
}

/** The largest whole multiple `k` of the units that fits `maxWidth x maxHeight` (at least 1). */
function fitMultiple([a, b]: [number, number], maxWidth: number, maxHeight: number): number {
  return Math.max(1, Math.floor(Math.min(maxWidth / a, maxHeight / b)));
}

const clamp = (value: number, low: number, high: number) => Math.min(Math.max(value, low), high);

/** The opening rectangle of a tab: the whole image for Free, else the largest centred exact-ratio rectangle. */
export function initialCrop(ratio: CropRatio, imageWidth: number, imageHeight: number): CropRect {
  const units = ratioUnits(ratio, imageWidth, imageHeight);
  if (!units) return { x: 0, y: 0, width: imageWidth, height: imageHeight };
  const k = fitMultiple(units, imageWidth, imageHeight);
  const width = units[0] * k;
  const height = units[1] * k;
  return { x: Math.floor((imageWidth - width) / 2), y: Math.floor((imageHeight - height) / 2), width, height };
}

/** Drags the whole rectangle, kept inside the image. */
export function moveCrop(rect: CropRect, dx: number, dy: number, imageWidth: number, imageHeight: number): CropRect {
  return {
    ...rect,
    x: Math.round(clamp(rect.x + dx, 0, imageWidth - rect.width)),
    y: Math.round(clamp(rect.y + dy, 0, imageHeight - rect.height)),
  };
}

/**
 * Drags one of the eight handles by `(dx, dy)`. The opposite corner (or edge) stays put; a locked
 * ratio grows by whole unit multiples and never leaves the image.
 */
export function resizeCrop(
  rect: CropRect,
  handle: CropHandle,
  dx: number,
  dy: number,
  ratio: CropRatio,
  imageWidth: number,
  imageHeight: number,
): CropRect {
  const west = handle.includes('w');
  const east = handle.includes('e');
  const north = handle.includes('n');
  const south = handle.includes('s');
  const right = rect.x + rect.width;
  const bottom = rect.y + rect.height;
  const units = ratioUnits(ratio, imageWidth, imageHeight);

  if (!units) {
    const x0 = west ? clamp(rect.x + dx, 0, right - MIN_EDGE) : rect.x;
    const x1 = east ? clamp(right + dx, rect.x + MIN_EDGE, imageWidth) : right;
    const y0 = north ? clamp(rect.y + dy, 0, bottom - MIN_EDGE) : rect.y;
    const y1 = south ? clamp(bottom + dy, rect.y + MIN_EDGE, imageHeight) : bottom;
    return { x: Math.round(x0), y: Math.round(y0), width: Math.round(x1 - x0), height: Math.round(y1 - y0) };
  }

  const [a, b] = units;
  // The size the pointer asks for, then the room the fixed side leaves.
  const wantedWidth = rect.width + (east ? dx : west ? -dx : 0);
  const wantedHeight = rect.height + (south ? dy : north ? -dy : 0);
  const centerX = rect.x + rect.width / 2;
  const centerY = rect.y + rect.height / 2;
  const roomWidth = east ? imageWidth - rect.x : west ? right : 2 * Math.min(centerX, imageWidth - centerX);
  const roomHeight = south ? imageHeight - rect.y : north ? bottom : 2 * Math.min(centerY, imageHeight - centerY);
  const horizontal = east || west;
  const vertical = north || south;
  const wanted = horizontal && vertical
    ? Math.max(wantedWidth / a, wantedHeight / b)
    : horizontal ? wantedWidth / a : wantedHeight / b;
  const minK = Math.max(1, Math.ceil(MIN_EDGE / Math.min(a, b)));
  const maxK = fitMultiple(units, roomWidth, roomHeight);
  const k = clamp(Math.floor(wanted), Math.min(minK, maxK), maxK);
  const width = a * k;
  const height = b * k;
  const x = east ? rect.x : west ? right - width : Math.round(centerX - width / 2);
  const y = south ? rect.y : north ? bottom - height : Math.round(centerY - height / 2);
  return { x: clamp(x, 0, imageWidth - width), y: clamp(y, 0, imageHeight - height), width, height };
}

/** The encoding of the cropped blob: the source type, JPEG for anything a canvas cannot write back (HEIC). */
export function cropOutputMime(sourceMime: string): 'image/jpeg' | 'image/png' | 'image/webp' {
  return sourceMime === 'image/png' || sourceMime === 'image/webp' ? sourceMime : 'image/jpeg';
}
