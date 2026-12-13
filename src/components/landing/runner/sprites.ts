


// Canvas values mirror the static CSS palette.
export const C = {
  bg: '#000000', bg2: '#080808', surface: '#16181C',
  surface2: '#1D1F23', surface3: '#25282C',
  border: '#2F3336', borderStrong: '#3E4144',
  text: '#E7E9EA', muted: '#A4A8AC', muted2: '#7D919F',
  accent: '#3FD68C',
  red: '#F87171', amber: '#FBBF24', blue: '#7DA3F0', green: '#34D399',
};

/**
 * Height of the logical art-pixel space the canvas is drawn in. The backing
 * store is scaled by an INTEGER factor to roughly this height, so one art pixel
 * is ~4 CSS px on a 280px strip - the x3 sprite upscale lives entirely here.
 */
export const TARGET_LOGICAL_H = 64;

/** Fit the canvas backing store to its CSS box and return the integer art scale. */
export function fitCanvas(
  canvas: HTMLCanvasElement,
  ctx: CanvasRenderingContext2D,
): { viewW: number; viewH: number } | null {
  const rect = canvas.getBoundingClientRect();
  if (rect.width === 0 || rect.height === 0) return null;
  const dpr = Math.min(window.devicePixelRatio || 1, 3);
  const bw = Math.max(1, Math.round(rect.width * dpr));
  const bh = Math.max(1, Math.round(rect.height * dpr));
  if (canvas.width !== bw || canvas.height !== bh) {
    canvas.width = bw;
    canvas.height = bh;
  }
  const scale = Math.max(3, Math.round(bh / TARGET_LOGICAL_H));
  ctx.setTransform(scale, 0, 0, scale, 0, 0);
  ctx.imageSmoothingEnabled = false;
  return { viewW: bw / scale, viewH: bh / scale };
}

/** Paint a pixel map (strings of palette chars; unknown chars are transparent). */
export function drawMap(
  ctx: CanvasRenderingContext2D,
  map: readonly string[],
  palette: Record<string, string>,
  x: number,
  y: number,
): void {
  const bx = Math.round(x);
  const by = Math.round(y);
  for (let r = 0; r < map.length; r++) {
    const row = map[r];
    for (let c = 0; c < row.length; c++) {
      const color = palette[row[c]];
      if (!color) continue;
      ctx.fillStyle = color;
      ctx.fillRect(bx + c, by + r, 1, 1);
    }
  }
}

// ─── Miner v2 (16w x 18h, facing right, pickaxe bobbing over the shoulder) ───

// QA round 2: must READ as a miner - amber hard hat with a bright headlamp dot,
// accent hi-vis vest over dark workwear, chunky boots, pickaxe moving with the
// run cycle. H hat / L lamp / F face / E eye / V vest / Z vest zip / B dark
// workwear / G glove / P pick handle / X pick head / O boots.
export const MINER_PALETTE: Record<string, string> = {
  H: C.amber,
  L: C.text,
  F: C.text,
  E: C.bg,
  V: C.accent,
  Z: C.borderStrong,
  B: C.borderStrong,
  G: C.muted,
  P: C.amber,
  X: C.muted,
  O: C.muted2,
};

// Pick up-swing (frames 1/3) vs down-swing (frame 2) - the axe visibly works.
const MINER_TOP_A: readonly string[] = [
  '..XXX...........',
  '.XXXXX..........',
  '.XXXPP..........',
  '..XX..PP........',
  '.......PP.......',
  '.....HHHHHHH....',
  '....HHHHHHHHH...',
  '....HHHHHHHLL...',
  '.....FFFFFFF....',
  '.....FFFFEFF....',
  '.....FFFFFFF....',
  '....VVVVZVVVV...',
  '...GVVVVZVVVVG..',
  '....VVVVZVVV....',
];
const MINER_TOP_B: readonly string[] = [
  '................',
  '..XXX...........',
  '.XXXXX..........',
  '.XXXPPPP........',
  '..XX...PP.......',
  '.....HHHHHHH....',
  '....HHHHHHHHH...',
  '....HHHHHHHLL...',
  '.....FFFFFFF....',
  '.....FFFFEFF....',
  '.....FFFFFFF....',
  '....VVVVZVVVV...',
  '...GVVVVZVVVVG..',
  '....VVVVZVVV....',
];

export const MINER_RUN_1: readonly string[] = [
  ...MINER_TOP_A,
  '.....BB..BB.....',
  '....BB....BB....',
  '...OOO....OOO...',
  '................',
];
export const MINER_RUN_2: readonly string[] = [
  ...MINER_TOP_B,
  '......BBBB......',
  '.....BB.BB......',
  '....OOO.OOO.....',
  '................',
];
export const MINER_RUN_3: readonly string[] = [
  ...MINER_TOP_A,
  '.....BB.BB......',
  '.....BB...BB....',
  '....OOO..OOO....',
  '................',
];
export const MINER_JUMP: readonly string[] = [
  ...MINER_TOP_B,
  '.....BB.BB......',
  '....OBB.BBO.....',
  '....OO..OO......',
  '................',
];
export const MINER_STAND: readonly string[] = [
  ...MINER_TOP_A,
  '.....BBBB.......',
  '.....BB.BB......',
  '....OOO.OOO.....',
  '................',
];
export const MINER_W = 16;
export const MINER_H = 18;

// ─── Pickups (7x7) ────────────────────────────────────────────────────────────

export const PICKUP_PALETTE: Record<string, string> = {
  R: C.red,
  G: C.green,
  U: C.blue,
  D: C.accent,
  W: C.text,
};
export const MAP_HEART: readonly string[] = [
  '.RR.RR.',
  'RRRRRRR',
  'RRRRRRR',
  '.RRRRR.',
  '..RRR..',
  '...R...',
  '.......',
];
export const MAP_REPOST: readonly string[] = [
  '.GGGG..',
  'G....G.',
  '...GGGG',
  '....GG.',
  '.GG....',
  'GGGG...',
  '.G....G',
];
export const MAP_COMMENT: readonly string[] = [
  '.UUUUUUU.',
  'UUUUUUUUU',
  'UUWUWUWUU',
  'UUUUUUUUU',
  '.UUUUUUU.',
  '..UU.....',
  '.U.......',
];
export const MAP_GEM: readonly string[] = [
  '..DDD..',
  '.DDWDD.',
  'DDDDDDD',
  '.DDDDD.',
  '..DDD..',
  '...D...',
  '.......',
];

// Cricket obstacle (9x6) - the dead-silence reply guy. Hostile-red like every
// obstacle (QA round 2: collectibles glow warm, obstacles read red).
export const CRICKET_PALETTE: Record<string, string> = { g: C.red, d: C.muted2 };
export const MAP_CRICKET: readonly string[] = [
  '..g...g..',
  '...ggg...',
  '..ggggg..',
  '.ggggggg.',
  'g.gg.gg.g',
  '.d.....d.',
];

// ─── Signpost (poster only): board with abstract dash-text + a wooden post ────

// W board / R board border / T abstract text dashes / P post.
const SIGN_PALETTE: Record<string, string> = {
  W: C.surface2,
  R: C.borderStrong,
  T: C.muted,
  P: C.muted2,
};
const MAP_SIGN: readonly string[] = [
  'RRRRRRRRRRRRRRRRRR',
  'RWWWWWWWWWWWWWWWWR',
  'RWTTTT.TTT.TTTTWWR',
  'RWWWWWWWWWWWWWWWWR',
  'RWTTT.TTTTT.TTWWWR',
  'RWWWWWWWWWWWWWWWWR',
  'RRRRRRRRRRRRRRRRRR',
  '........PP........',
  '........PP........',
  '........PP........',
  '........PP........',
  '........PP........',
];

// ─── Static idle poster (one paint, zero rAF) ─────────────────────────────────

/**
 * Paint the at-rest scene: night ridge line, ground, the miner standing next to
 * a signpost (the reference "PRESS SPACE" post; the real localized CTA is DOM
 * text rendered by the section). Called once on mount and on resize only.
 */
export function paintPoster(canvas: HTMLCanvasElement): void {
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  const view = fitCanvas(canvas, ctx);
  if (!view) return;
  const { viewW, viewH } = view;
  const ground = viewH - 9;

  // Transparent base: the strip blends seamlessly with the page background.
  ctx.clearRect(0, 0, viewW, viewH);

  // Far ridge (subtle grey mountains) + a few accent ore sparkles
  ctx.fillStyle = C.surface;
  for (let i = 0; i < Math.ceil(viewW / 90) + 1; i++) {
    const bx = i * 90 - 20 + ((i * 37) % 23);
    const h = 18 + ((i * 13) % 9);
    ctx.beginPath();
    ctx.moveTo(bx, ground);
    ctx.lineTo(bx + 28 + ((i * 7) % 10), ground - h);
    ctx.lineTo(bx + 62, ground);
    ctx.closePath();
    ctx.fill();
  }
  ctx.fillStyle = C.accent;
  ctx.globalAlpha = 0.5;
  for (let i = 0; i < Math.ceil(viewW / 130); i++) {
    ctx.fillRect(38 + i * 130, ground - 8 - ((i * 11) % 7), 1, 1);
  }
  ctx.globalAlpha = 1;

  // Ground line + dust ticks
  ctx.fillStyle = C.borderStrong;
  ctx.fillRect(0, Math.round(ground), viewW, 1);
  ctx.fillStyle = C.border;
  for (let i = 0; i < Math.ceil(viewW / 26); i++) {
    ctx.fillRect(i * 26 + ((i * 17) % 11), Math.round(ground) + 3 + ((i * 13) % 4), 5, 1);
  }

  // Miner + signpost, centered as a group
  const groupW = MINER_W + 10 + 18;
  const left = Math.round((viewW - groupW) / 2);
  drawMap(ctx, MINER_STAND, MINER_PALETTE, left, ground - MINER_H);
  drawMap(ctx, MAP_SIGN, SIGN_PALETTE, left + MINER_W + 10, ground - 12);
}
