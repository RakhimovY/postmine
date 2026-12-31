import { BASE } from '@/lib/seo-alternates';
import { safeAvatarUrl } from './fxtwitter';
import { layoutCircle, type CircleLabel } from './layout';
import type { Member, Person } from './types';

/** Export side; the on-page copy draws the same picture at `pixelRatio` times this. */
export const CIRCLE_PNG_SIZE = 1200;
type CirclePalette = { ink: string; inkMuted: string; pill: string; bg1: string; bg2: string; avatarFallback: string; ownerRing: string };
const MEMBER_RING = 'rgba(255, 255, 255, 0.95)';
/** The small PostMine bird above the footer link: hugging for a circle drawn from a friend's share, waving otherwise. */
export type CircleBird = 'hug' | 'wave';
const BIRD_SRC: Record<CircleBird, string> = { hug: '/x-circle/paper-hug.webp', wave: '/x-circle/paper-wave.webp' };
const BIRD_SIZE = 160;
const FOOTER_LINK = `${new URL(BASE).host}/x-circle`;

// A circle is redrawn as it fills in (progressive result); each image is fetched once.
const images = new Map<string, Promise<HTMLImageElement | null>>();

function loadImage(url: string): Promise<HTMLImageElement | null> {
  if (!url) return Promise.resolve(null);
  const cached = images.get(url);
  if (cached) return cached;
  const { promise, resolve } = Promise.withResolvers<HTMLImageElement | null>();
  const image = new Image();
  image.crossOrigin = 'anonymous';
  image.onload = () => resolve(image);
  image.onerror = () => {
    images.delete(url);
    resolve(null);
  };
  image.src = url;
  images.set(url, promise);
  return promise;
}

/** How long a picture waits for one image; one that has not loaded by then is drawn as its initial. */
export const IMAGE_WAIT_MS = 1500;

/**
 * The image if it loads by `deadline` (epoch ms), else null for this picture. The load keeps going;
 * when a late image does arrive, `onLate` tells the caller a redraw would now carry it.
 */
function loadImageWithin(url: string, deadline: number, onLate?: () => void): Promise<HTMLImageElement | null> {
  const { promise, resolve } = Promise.withResolvers<HTMLImageElement | null>();
  let late = false;
  const timer = setTimeout(() => {
    late = true;
    resolve(null);
  }, Math.max(0, deadline - Date.now()));
  void loadImage(url).then((image) => {
    clearTimeout(timer);
    if (late && image) onLate?.();
    resolve(image);
  });
  return promise;
}

function roundedRect(ctx: CanvasRenderingContext2D, x: number, y: number, width: number, height: number, radius: number) {
  ctx.beginPath();
  if (typeof ctx.roundRect === 'function') ctx.roundRect(x, y, width, height, radius);
  else ctx.rect(x, y, width, height);
}

function drawAvatar(ctx: CanvasRenderingContext2D, person: Person, x: number, y: number, d: number, image: HTMLImageElement | null, font: string, palette: CirclePalette, ring = MEMBER_RING) {
  ctx.save();
  ctx.beginPath();
  ctx.arc(x, y, d / 2, 0, Math.PI * 2);
  ctx.closePath();
  if (image) {
    ctx.clip();
    const side = Math.min(image.naturalWidth, image.naturalHeight);
    ctx.drawImage(image, (image.naturalWidth - side) / 2, (image.naturalHeight - side) / 2, side, side, x - d / 2, y - d / 2, d, d);
  } else {
    ctx.fillStyle = palette.avatarFallback;
    ctx.fill();
    ctx.fillStyle = palette.ink;
    ctx.font = `800 ${Math.round(d * 0.42)}px ${font}`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(person.handle.charAt(0).toUpperCase(), x, y + 0.03 * d);
  }
  ctx.restore();
  ctx.beginPath();
  ctx.arc(x, y, d / 2, 0, Math.PI * 2);
  ctx.lineWidth = Math.max(2.5, 0.03 * d);
  ctx.strokeStyle = ring;
  ctx.stroke();
}

function fitText(ctx: CanvasRenderingContext2D, text: string, maxWidth: number): string {
  if (ctx.measureText(text).width <= maxWidth) return text;
  let cut = text;
  while (cut.length > 1 && ctx.measureText(`${cut}…`).width > maxWidth) cut = cut.slice(0, -1);
  return `${cut}…`;
}

/** `@handle` on a rounded pill in the lower part of its own avatar. */
function drawLabel(ctx: CanvasRenderingContext2D, handle: string, label: CircleLabel, font: string, palette: CirclePalette) {
  ctx.font = `700 ${label.fontSize}px ${font}`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  const text = fitText(ctx, `@${handle}`, label.maxTextWidth);
  const width = ctx.measureText(text).width + 0.9 * label.fontSize;
  roundedRect(ctx, label.x - width / 2, label.y - label.height / 2, width, label.height, label.radius);
  ctx.fillStyle = palette.pill;
  ctx.fill();
  ctx.fillStyle = palette.ink;
  ctx.fillText(text, label.x, label.y + 1);
}

/** Footer box: lines of text on a rounded panel whose bottom edge sits at `bottom`. */
function drawFooterBox(ctx: CanvasRenderingContext2D, edge: number, bottom: number, lines: { text: string; font: string; color: string }[], align: 'left' | 'right', fill: string) {
  const lineGaps = [30, 24];
  const width = Math.max(...lines.map((line) => { ctx.font = line.font; return ctx.measureText(line.text).width; })) + 36;
  const height = lines.reduce((total, _, index) => total + lineGaps[index], 0) + 20;
  const x = align === 'left' ? edge : edge - width;
  const y = bottom - height;
  roundedRect(ctx, x, y, width, height, 12);
  ctx.fillStyle = fill;
  ctx.fill();
  ctx.textAlign = 'left';
  ctx.textBaseline = 'alphabetic';
  let baseline = y + 33;
  lines.forEach((line, index) => {
    ctx.font = line.font;
    ctx.fillStyle = line.color;
    ctx.fillText(line.text, x + 18, baseline);
    baseline += lineGaps[index + 1] ?? 0;
  });
}

/**
 * Draws the circle (CutNoodle geometry, PostMine palette) and resolves its PNG. The picture is
 * laid out on a 1200x1200 canvas; `pixelRatio` renders the same picture at another pixel
 * density (the on-page copy is drawn at its CSS size times devicePixelRatio, so the browser
 * never rescales it), while the exported file stays 1200x1200.
 */
export async function renderCirclePng(owner: Person, members: Member[], options: { count?: number; date?: Date; pixelRatio?: number; bird?: CircleBird; onLateImage?: () => void; imagesBy?: number } = {}): Promise<Blob> {
  const ratio = options.pixelRatio ?? 1;
  if (!(ratio > 0)) throw new Error('pixelRatio must be positive');
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = Math.ceil(CIRCLE_PNG_SIZE * ratio);
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Canvas 2D context unavailable');
  ctx.scale(ratio, ratio);
  ctx.imageSmoothingQuality = 'high';
  await document.fonts?.ready;
  const font = getComputedStyle(document.body).fontFamily || 'system-ui, sans-serif';
  const css = getComputedStyle(document.documentElement);
  const ink = css.getPropertyValue('--xc-ink').trim();
  const palette: CirclePalette = {
    ink,
    inkMuted: `color-mix(in srgb, ${ink} 78%, transparent)`,
    pill: css.getPropertyValue('--xc-pill').trim(),
    bg1: css.getPropertyValue('--xc-bg-1').trim(),
    bg2: css.getPropertyValue('--xc-bg-2').trim(),
    avatarFallback: css.getPropertyValue('--xc-avatar-fallback').trim(),
    ownerRing: css.getPropertyValue('--accent').trim(),
  };
  const background = ctx.createLinearGradient(0, 0, CIRCLE_PNG_SIZE, CIRCLE_PNG_SIZE);
  background.addColorStop(0, palette.bg1);
  background.addColorStop(1, palette.bg2);
  ctx.fillStyle = background;
  ctx.fillRect(0, 0, CIRCLE_PNG_SIZE, CIRCLE_PNG_SIZE);
  const layout = layoutCircle(members, options);
  const people = [owner, ...members.slice(0, layout.nodes.length)];
  // Images wait until the shared deadline of the final circle, or IMAGE_WAIT_MS for any other picture.
  const deadline = options.imagesBy ?? Date.now() + IMAGE_WAIT_MS;
  const [bird, ...avatars] = await Promise.all([loadImageWithin(BIRD_SRC[options.bird ?? 'wave'], deadline, options.onLateImage), ...people.map((person) => loadImageWithin(safeAvatarUrl(person.avatar), deadline, options.onLateImage))]);
  for (const node of layout.nodes) drawAvatar(ctx, members[node.rank - 1], node.x, node.y, node.d, avatars[node.rank], font, palette);
  for (const label of layout.labels) drawLabel(ctx, members[label.rank - 1].handle, label, font, palette);
  drawAvatar(ctx, owner, layout.center.x, layout.center.y, layout.center.d, avatars[0], font, palette, palette.ownerRing);
  // "26 Sep 2026" on every engine (en-GB prints "Sept" on current ICU).
  const day = options.date ?? new Date();
  const date = `${day.getDate()} ${day.toLocaleDateString('en-US', { month: 'short' })} ${day.getFullYear()}`;
  drawFooterBox(ctx, 30, 1170, [
    { text: `@${owner.handle}`, font: `800 24px ${font}`, color: palette.ink },
    { text: `X circle, ${date}`, font: `600 17px ${font}`, color: palette.inkMuted },
  ], 'left', palette.pill);
  drawFooterBox(ctx, 1170, 1170, [{ text: `Make yours: ${FOOTER_LINK}`, font: `700 19px ${font}`, color: palette.ink }], 'right', palette.pill);
  // Bottom-right, standing on the link box (whose top edge is at y = 1120).
  if (bird) {
    const scale = BIRD_SIZE / Math.max(bird.naturalWidth, bird.naturalHeight);
    const width = bird.naturalWidth * scale;
    const height = bird.naturalHeight * scale;
    ctx.drawImage(bird, 1170 - width, 1112 - height, width, height);
  }
  const { promise, resolve, reject } = Promise.withResolvers<Blob>();
  canvas.toBlob((blob) => blob ? resolve(blob) : reject(new Error('PNG export failed')), 'image/png');
  return promise;
}
