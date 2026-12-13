/**
 * pixel-dissolve - the shared canvas tile-dissolve effect (W13), extracted from the landing
 * PixelReveal so the SAME quantized-pixel look drives two directions (DRY):
 *
 *   - 'reveal'  : the block MATERIALISES out of page-background pixels (entrance). The canvas
 *                 starts as a full cover; each tile fades 1 -> 2/3 -> 1/3 -> 0 at its own random
 *                 moment, uncovering the content underneath. This is the landing CTA entrance.
 *   - 'dissolve': the block DISSOLVES INTO page-background pixels (exit). The canvas starts
 *                 transparent; each tile ramps 0 -> 1/3 -> 2/3 -> 1, covering the content. This is
 *                 the opportunity-dismiss exit (W13) - played FASTER than the entrance so the
 *                 removal feels snappier than the appearance (founder decision 2026-07-03).
 *
 * The tile colour reads `var(--bg)` at runtime (tokens, no raw hex). The caller owns
 * reduced-motion (never call this when the user opted out) and the host geometry: render the
 * canvas as an absolute-inset LAST child of a `position: relative` host.
 */

const TILE = 30; // CSS px per tile
const STEPS = 3; // quantized alpha steps per tile
/** Fraction of the run each tile spends transitioning (the rest is its random start offset). */
const TILE_WINDOW = 0.3;
/** Max random start offset (so the last tiles still finish inside the duration: 0.7 + 0.3 = 1). */
const START_SPREAD = 0.7;

export type PixelDissolveDirection = 'reveal' | 'dissolve';

function readToken(name = '--bg'): string {
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim() || '#0A0A0B';
}

function measure(canvas: HTMLCanvasElement, host: HTMLElement): { ctx: CanvasRenderingContext2D | null; cw: number; ch: number } {
  const cw = host.clientWidth;
  const ch = host.clientHeight;
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  canvas.width = Math.round(cw * dpr);
  canvas.height = Math.round(ch * dpr);
  // getContext can THROW in canvas-less environments (e.g. jsdom without the native canvas pkg),
  // not just return null - treat both as "no canvas" so the caller degrades gracefully (onDone).
  let ctx: CanvasRenderingContext2D | null = null;
  try {
    ctx = canvas.getContext('2d');
  } catch {
    ctx = null;
  }
  if (ctx) ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  return { ctx, cw, ch };
}

/**
 * Paint the FULL page-background cover over the host (the reveal's anti-flash pre-state, before the
 * block scrolls into view). Idempotent; safe to call on resize while still covered.
 */
export function paintPixelCover(canvas: HTMLCanvasElement): void {
  const host = canvas.parentElement;
  if (!host) return;
  const { ctx, cw, ch } = measure(canvas, host);
  if (!ctx) return;
  ctx.fillStyle = readToken();
  ctx.fillRect(0, 0, cw, ch);
}

/**
 * Run the dissolve. Returns a cancel function (call on unmount / interruption). `onDone` fires once
 * the animation completes: for 'reveal' the canvas is hidden (content fully shown); for 'dissolve'
 * the canvas is left as a full cover (content fully hidden) so the caller can collapse it away.
 */
export function runPixelDissolve(
  canvas: HTMLCanvasElement,
  opts: { direction: PixelDissolveDirection; duration: number; colorVar?: string; onDone?: () => void },
): () => void {
  const { direction, duration, colorVar, onDone } = opts;
  const host = canvas.parentElement;
  if (!host) {
    onDone?.();
    return () => {};
  }
  const { ctx, cw, ch } = measure(canvas, host);
  if (!ctx) {
    onDone?.();
    return () => {};
  }
  const bg = readToken(colorVar);
  const cols = Math.ceil(cw / TILE);
  const rows = Math.ceil(ch / TILE);
  const thresholds = Array.from({ length: cols * rows }, () => Math.random() * START_SPREAD);

  // 'reveal' shows a full cover at frame 0 (so nothing flashes before it dissolves out).
  if (direction === 'reveal') {
    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, cw, ch);
  }

  const t0 = performance.now();
  let raf = 0;

  const frame = (now: number) => {
    const p = Math.min(1, (now - t0) / duration);
    ctx.clearRect(0, 0, cw, ch);
    ctx.fillStyle = bg;
    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        const t = thresholds[r * cols + c];
        // local progress of THIS tile through its transition window
        const lp = Math.min(1, Math.max(0, (p - t) / TILE_WINDOW));
        // covered-ness in quantized steps: reveal goes 1 -> 0, dissolve goes 0 -> 1
        const outAlpha = (STEPS - Math.floor(lp * STEPS)) / STEPS; // 1 .. 0
        const alpha = direction === 'reveal' ? outAlpha : 1 - outAlpha;
        if (alpha <= 0) continue;
        ctx.globalAlpha = alpha;
        ctx.fillRect(c * TILE, r * TILE, TILE, TILE);
      }
    }
    ctx.globalAlpha = 1;
    if (p < 1) {
      raf = requestAnimationFrame(frame);
      return;
    }
    if (direction === 'reveal') {
      canvas.style.display = 'none'; // fully revealed -> drop the layer
    } else {
      // fully dissolved -> leave a solid cover so the collapse has nothing flash back in.
      ctx.globalAlpha = 1;
      ctx.fillStyle = bg;
      ctx.fillRect(0, 0, cw, ch);
    }
    onDone?.();
  };
  raf = requestAnimationFrame(frame);

  return () => cancelAnimationFrame(raf);
}
