/** Handle pill drawn inside the lower part of its own avatar (CutNoodle geometry). */
export interface CircleLabel {
  /** Centre of the pill. */
  x: number;
  y: number;
  /** Largest pill the renderer may draw: text capped at `maxTextWidth` plus side padding. */
  width: number;
  height: number;
  /** Corner radius of the pill (height / 2.4). */
  radius: number;
  fontSize: number;
  maxTextWidth: number;
  rank: number;
}

export interface CircleLayout {
  center: { x: number; y: number; d: number };
  rings: { radius: number; d: number; count: number }[];
  nodes: { x: number; y: number; d: number; rank: number }[];
  labels: CircleLabel[];
}

const CANVAS_CENTER = 600;
const GAP = 9;
/** Fewest characters (at ~0.6 em each) worth a pill; below that the font steps down instead. */
const MIN_LABEL_CHARS = 5;

/**
 * The pill for an avatar of diameter `d`: centred at 0.3 d below the avatar's centre, and as
 * wide as the avatar's visible disk (inside the white ring) allows for its rounded bottom
 * corners. The font starts at `clamp(11, 0.13 d, 19)` and steps down (not below 11) while the
 * disk leaves room for fewer than MIN_LABEL_CHARS characters; null when even that does not fit.
 */
function fitLabel(d: number): { fontSize: number; maxTextWidth: number; height: number; radius: number } | null {
  const disk = d / 2 - Math.max(2.5, 0.03 * d) / 2;
  for (let fontSize = Math.max(11, Math.min(19, 0.13 * d)); fontSize >= 11; fontSize -= 1) {
    const height = 1.55 * fontSize;
    const radius = height / 2.4;
    // The bottom corner arcs are the farthest points: their centres must sit `radius` inside the disk.
    const reach = (disk - radius) ** 2 - (0.3 * d + height / 2 - radius) ** 2;
    if (reach <= 0) continue;
    const maxTextWidth = 2 * (radius + Math.sqrt(reach)) - 0.9 * fontSize;
    if (maxTextWidth >= MIN_LABEL_CHARS * 0.6 * fontSize) return { fontSize, maxTextWidth, height, radius };
  }
  return null;
}

/**
 * CutNoodle's ring packing on the 1200x1200 canvas: a 200px owner disc, ring k avatars of
 * `200*max(0.3, 0.72*0.81^k)` with 9px gaps, ring k turned by 0.53k rad, a short last ring
 * spread over the previous ring's slot count by shrinking its avatars, then everything scaled
 * by `min(1.6, 542/R)` so the outer edge sits 58px inside the canvas.
 */
export function layoutCircle(members: readonly unknown[], { count = 50 }: { count?: number } = {}): CircleLayout {
  let remaining = Math.min(50, Math.max(0, Math.floor(count)), members.length);
  const rawRings: { radius: number; d: number; count: number }[] = [];
  const rawNodes: { x: number; y: number; d: number }[] = [];
  let outer = 100;
  for (let k = 0; remaining > 0; k++) {
    let d = 200 * Math.max(0.3, 0.72 * 0.81 ** k);
    let radius = outer + GAP + d / 2;
    const capacity = Math.max(1, Math.floor((2 * Math.PI * radius) / (d + GAP)));
    let placed = Math.min(capacity, remaining);
    const left = remaining - placed;
    if (left > 0 && remaining >= 6 && left <= Math.max(2, Math.floor(0.45 * capacity))) {
      placed = remaining;
      d = Math.min(d, ((2 * Math.PI * (outer + GAP)) / placed - GAP) / (1 - Math.PI / placed));
      radius = outer + GAP + d / 2;
    }
    const start = -Math.PI / 2 + 0.53 * k;
    for (let j = 0; j < placed; j++) {
      const angle = start + (2 * Math.PI * j) / placed;
      rawNodes.push({ x: radius * Math.cos(angle), y: radius * Math.sin(angle), d });
    }
    rawRings.push({ radius, d, count: placed });
    remaining -= placed;
    outer = radius + d / 2;
  }
  const scale = Math.min(1.6, 542 / outer);
  const nodes = rawNodes.map((node, index) => ({
    x: CANVAS_CENTER + node.x * scale,
    y: CANVAS_CENTER + node.y * scale,
    d: node.d * scale,
    rank: index + 1,
  }));
  const labels: CircleLabel[] = nodes.flatMap((node) => {
    const fit = node.d >= 44 ? fitLabel(node.d) : null;
    return fit ? [{ x: node.x, y: node.y + 0.3 * node.d, width: fit.maxTextWidth + 0.9 * fit.fontSize, height: fit.height, radius: fit.radius, fontSize: fit.fontSize, maxTextWidth: fit.maxTextWidth, rank: node.rank }] : [];
  });
  return {
    center: { x: CANVAS_CENTER, y: CANVAS_CENTER, d: 200 * scale },
    rings: rawRings.map(({ radius, d, count: ringCount }) => ({ radius: radius * scale, d: d * scale, count: ringCount })),
    nodes,
    labels,
  };
}
