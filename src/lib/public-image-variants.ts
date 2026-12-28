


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

/** The same paper bird standing with a miner's helmet and lantern: the landing's closing block. */
export const CLOSING_BIRD = variant('landing/birds/miner.png', '/landing/birds/miner', [240, 480], { width: 938, height: 1078 });

/** Real captures of the app with demo data, by name: CSS width and height. `-phone` is the 360px app, `-wide` the 430px one of the hero and of the Feeds card's reply step. X is captured dark only. */
export const APP_SCREENS = {
  'feeds-list': [840, 740],
  'feeds-menu': [840, 740],
  'feeds-composer-open': [840, 800],
  'feeds-generate-open': [840, 800],
  'feeds-thinking': [840, 800],
  'feeds-reply-ready': [840, 800],
  'my-replies': [840, 800],
  'composer-empty': [840, 460],
  'composer-recording-1': [840, 460],
  'composer-recording-2': [840, 460],
  'composer-recording-3': [840, 460],
  'composer-result': [840, 460],
  'studio-review': [840, 740],
  'studio-review-scheduled': [840, 740],
  'studio-writers': [840, 740],
  'queue-list': [840, 800],
  'analytics-page': [840, 570],
  'analytics-calendar': [840, 420],
  'x-side-panel': [976, 591],
  'x-post': [976, 591],
  'x-thinking': [976, 591],
  'x-reply-ready': [976, 591],
  'app-home': [1440, 900],
  'feeds-list-phone': [360, 780],
  'feeds-menu-phone': [360, 780],
  'feeds-composer-open-phone': [360, 780],
  'feeds-generate-open-phone': [360, 780],
  'feeds-thinking-phone': [360, 780],
  'feeds-reply-ready-phone': [360, 780],
  'mentions-list-phone': [360, 780],
  'mentions-reply-ready-phone': [360, 780],
  'my-replies-phone': [360, 890],
  'composer-empty-phone': [360, 780],
  'composer-recording-1-phone': [360, 650],
  'composer-recording-2-phone': [360, 650],
  'composer-recording-3-phone': [360, 650],
  'composer-result-phone': [360, 780],
  'studio-review-phone': [360, 780],
  'studio-review-scheduled-phone': [360, 780],
  'studio-writers-phone': [360, 780],
  'queue-list-phone': [360, 680],
  'analytics-page-phone': [360, 700],
  'analytics-calendar-phone': [360, 420],
  'x-side-panel-phone': [360, 780],
  'x-post-phone': [360, 780],
  'x-thinking-phone': [360, 780],
  'x-reply-ready-phone': [360, 780],
  'feeds-list-wide': [430, 494],
  'feeds-composer-open-wide': [430, 625],
  'feeds-generate-open-wide': [430, 625],
  'feeds-reply-ready-wide': [430, 625],
  'mentions-list-wide': [430, 435],
  'composer-recording-1-wide': [430, 650],
  'composer-recording-2-wide': [430, 650],
  'composer-recording-3-wide': [430, 650],
  'composer-result-wide': [430, 650],
  'studio-review-wide': [430, 780],
  'analytics-page-wide': [430, 364],
} as const;
export type AppScreen = keyof typeof APP_SCREENS;
const SCREEN_FILE_WIDTH = { 360: 900, 430: 1290, 840: 1680, 976: 2200, 1440: 1840 } as const;

export function screenVariant(name: AppScreen, theme: 'light' | 'dark'): PublicImageVariant {
  const base = `${name}-${name.startsWith('x-') ? 'dark' : theme}`;
  const [width, height] = APP_SCREENS[name];
  return variant(`landing/screens/${base}.png`, `/landing/screens/${base}`, [SCREEN_FILE_WIDTH[width]], { width, height });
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

const face = (name: string) => variant(`landing/people/${name}.png`, `/landing/people/${name}`, [96], { width: 96, height: 96 }, ['webp']);
/** Faces of the demo data, shown at or below 48 CSS px. */
export const FACES = { yerke: face('yerke'), marta: face('marta'), samir: face('samir'), aiko: face('aiko'), tom: face('tom'), lena: face('lena') } as const;

const productPage = (theme: 'light' | 'dark') => variant(`landing/product-page-${theme}.png`, `/landing/product-page-${theme}`, [640], { width: 800, height: 800 }, ['webp']);
/** The landing's own first screen (its left 800px at a 1200px window), small, as the product's page in the flow block: one capture per theme. */
export const PRODUCT_PAGE = { light: productPage('light'), dark: productPage('dark') } as const;

/** A frame of the tour film: the poster of the video card on phones. */
export const TOUR_POSTER = variant('landing/tour/poster.png', '/landing/tour/poster', [640, 1280], { width: 1920, height: 1080 });

/** The mark of buildwithyerke.com (its apple-touch-icon) for the footer link. */
export const FOUNDER_SITE_MARK = variant('brand/links/buildwithyerke.png', '/brand/links/buildwithyerke', [64], { width: 180, height: 180 }, ['webp']);

export const PUBLIC_IMAGE_VARIANTS: readonly PublicImageVariant[] = [
  ...(Object.keys(APP_SCREENS) as AppScreen[]).flatMap((name) => (name.startsWith('x-') ? ['dark' as const] : ['light' as const, 'dark' as const])
    .map((theme) => screenVariant(name, theme))),
  ...Object.values(DECK_ART),
  ...Object.values(HERO_BIRDS),
  CLOSING_BIRD,
  CANARY_MASCOT,
  CTA_TUNNEL,
  BRAND_MARK_SMALL,
  ...Object.values(FACES),
  ...Object.values(PRODUCT_PAGE),
  TOUR_POSTER,
  FOUNDER_SITE_MARK,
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
