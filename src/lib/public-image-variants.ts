


export type ImageFormat = 'avif' | 'webp';

export type PublicImageVariant = {
  /** Source PNG, relative to public/. Kept as the regeneration input. */
  source: string;
  /** Output path without width and extension, e.g. `/landing/hero-home-desktop`. */
  base: string;
  /** Output widths in ascending order; the last one equals the source width or is the phone-capped maximum. */
  widths: readonly number[];
  formats: readonly ImageFormat[];
  /** Intrinsic size of the source; reserves the aspect ratio before the file arrives. */
  width: number;
  height: number;
};

const FEATURE_WIDTHS = [640, 960, 1280, 1500] as const;
const MASCOT_WIDTHS = [320, 480, 640, 960] as const;
const MODERN_FORMATS = ['avif', 'webp'] as const;

function variant(
  source: string,
  base: string,
  widths: readonly number[],
  size: { width: number; height: number },
  formats: readonly ImageFormat[] = MODERN_FORMATS,
): PublicImageVariant {
  return { source, base, widths, formats, ...size };
}

const HERO_WIDTHS = [640, 960, 1280, 1600] as const;

/** Matching 16:9 captures of the PostMine Home dashboard. */
export const HERO_SHOT = {
  dark: variant('landing/hero-home-desktop.png', '/landing/hero-home-desktop', HERO_WIDTHS, { width: 1600, height: 900 }),
  light: variant('landing/hero-home-desktop-light.png', '/landing/hero-home-desktop-light', HERO_WIDTHS, { width: 1600, height: 900 }),
} as const;

/** Feature screenshots of the landing features. */
export function featureShot(slug: string, theme: 'dark' | 'light'): PublicImageVariant {
  return variant(`landing/features/${slug}-${theme}.png`, `/landing/features/${slug}-${theme}`, FEATURE_WIDTHS, { width: 1500, height: 750 });
}

/** The Roast mascot (Twitter Roast and X Circle share the canary). */
export const CANARY_MASCOT = variant('twitter-roast/canary.png', '/twitter-roast/canary', MASCOT_WIDTHS, { width: 1254, height: 1254 });

/** The art of the shared closing CTA (the right part is the picture, the left is dark). */
export const CTA_TUNNEL = variant('landing/cta-tunnel.png', '/landing/cta-tunnel', [720, 1080, 1440, 2172], { width: 2172, height: 724 });

/**
 * The small brand mark, rendered at or below 64 CSS px, so one 128 px WebP covers every 2x display
 * size. Generated from the founder-approved PNG; `mark-512.png` itself stays on disk for the OG route.
 */
export const BRAND_MARK_SMALL = variant('brand/tunnel-light/mark-512.png', '/brand/tunnel-light/mark', [128], { width: 512, height: 512 }, ['webp']);

export const PUBLIC_IMAGE_VARIANTS: readonly PublicImageVariant[] = [
  HERO_SHOT.dark,
  HERO_SHOT.light,
  featureShot('extension', 'dark'),
  featureShot('extension', 'light'),
  CANARY_MASCOT,
  CTA_TUNNEL,
  BRAND_MARK_SMALL,
];

export function variantPath(v: PublicImageVariant, width: number, format: ImageFormat): string {
  return `${v.base}-${width}.${format}`;
}

export function variantSrcSet(v: PublicImageVariant, format: ImageFormat): string {
  return v.widths.map((width) => `${variantPath(v, width, format)} ${width}w`).join(', ');
}

/** The `<img src>` for the browser that ignores srcset: the largest variant. */
export function variantSrc(v: PublicImageVariant, format: ImageFormat): string {
  return variantPath(v, v.widths[v.widths.length - 1], format);
}
