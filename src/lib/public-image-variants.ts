


export type ImageFormat = 'avif' | 'webp';

export type PublicImageVariant = {
  /** Source PNG, relative to public/. Kept as the regeneration input. */
  source: string;
  /** Output path without width and extension, e.g. `/landing/cta-tunnel`. */
  base: string;
  /** Output widths in ascending order; the last one equals the source width or is the phone-capped maximum. */
  widths: readonly number[];
  formats: readonly ImageFormat[];
  /** Intrinsic size of the source; reserves the aspect ratio before the file arrives. */
  width: number;
  height: number;
};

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

/** The night landscapes behind the landing deck cards. */
const deckArt = (name: string) =>
  variant(`landing/deck/${name}.png`, `/landing/deck/${name}`, [768, 1152, 1536], { width: 1536, height: 1024 });
export const DECK_ART = {
  valley: deckArt('valley'),
  entrance: deckArt('entrance'),
  lake: deckArt('lake'),
  ridge: deckArt('ridge'),
  rails: deckArt('rails'),
} as const;

/** The paper birds of the landing hero, cut out on transparency. */
const bird = (name: string, width: number, height: number) =>
  variant(`landing/birds/${name}.png`, `/landing/birds/${name}`, [160, 320], { width, height });
export const HERO_BIRDS = {
  glide: bird('glide', 575, 458),
  rise: bird('rise', 445, 537),
  soar: bird('soar', 886, 493),
} as const;

/** Real captures of the app with demo data (light, dark, and 360px `-phone` ones), by name: CSS width and height at desktop size. X itself is captured dark only. */
export const APP_SCREENS = {
  'app-home': [1440, 900],
  'feeds-list': [840, 800],
  'feeds-menu': [840, 800],
  'feeds-generate-open': [840, 800],
  'feeds-thinking': [840, 800],
  'feeds-reply-ready': [840, 800],
  'mentions-list': [840, 800],
  'mentions-reply-ready': [840, 800],
  'my-replies': [840, 800],
  'composer-empty': [840, 460],
  'composer-recording': [840, 460],
  'composer-result': [840, 460],
  'composer-scheduled': [840, 460],
  'studio-review': [840, 740],
  'studio-review-scheduled': [840, 740],
  'studio-writers': [840, 740],
  'queue-list': [840, 800],
  'analytics-page': [840, 570],
  'analytics-calendar': [840, 420],
  'x-side-panel': [1320, 800],
  'x-post': [1320, 800],
  'x-generate-open': [1320, 800],
  'x-thinking': [1320, 800],
  'x-reply-ready': [1320, 800],
} as const;
export type AppScreen = keyof typeof APP_SCREENS;
export const PHONE_SCREEN_WIDTH = 360;
const PHONE_SCREEN_HEIGHT: Partial<Record<AppScreen, number>> = { 'my-replies': 890, 'queue-list': 680, 'analytics-page': 700, 'analytics-calendar': 420 };
const SCREEN_FILE_WIDTH: Record<number, number> = { 840: 1680, 1320: 2200, 1440: 1840 };

export function screenVariant(name: AppScreen, theme: 'light' | 'dark', phone: boolean): PublicImageVariant {
  const base = `${name}${phone ? '-phone' : ''}-${name.startsWith('x-') ? 'dark' : theme}`;
  const [width, height] = phone ? [PHONE_SCREEN_WIDTH, PHONE_SCREEN_HEIGHT[name] ?? 780] : APP_SCREENS[name];
  return variant(`landing/screens/${base}.png`, `/landing/screens/${base}`, [phone ? 900 : SCREEN_FILE_WIDTH[width]], { width, height });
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
  ...(Object.keys(APP_SCREENS) as AppScreen[]).flatMap((name) => (name.startsWith('x-') ? ['dark' as const] : ['light' as const, 'dark' as const])
    .flatMap((theme) => [screenVariant(name, theme, false), screenVariant(name, theme, true)])),
  ...Object.values(DECK_ART),
  ...Object.values(HERO_BIRDS),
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
