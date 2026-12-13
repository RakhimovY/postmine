


import { isInteractiveEventTarget } from './discount';
import {
  C,
  fitCanvas,
  drawMap,
  MINER_PALETTE,
  MINER_RUN_1,
  MINER_RUN_2,
  MINER_RUN_3,
  MINER_JUMP,
  MINER_W,
  MINER_H,
  PICKUP_PALETTE,
  MAP_HEART,
  MAP_REPOST,
  MAP_COMMENT,
  MAP_GEM,
  CRICKET_PALETTE,
  MAP_CRICKET,
} from './sprites';

// ─── Public contract ──────────────────────────────────────────────────────────

export interface RunnerStrings {
  /** HUD score label, e.g. "SCORE". */
  score: string;
  /** Centered overlay when auto-paused (blur / offscreen). */
  paused: string;
  /** Small hint under the paused label ("tap or Space to continue"). */
  resumeHint: string;
}

export interface RunnerOptions {
  strings: RunnerStrings;
  /** prefers-reduced-motion: disables the death screen-shake. */
  reducedMotion: boolean;
  

  hudInsetRight?: number;
  

  captureKeys?(target: EventTarget | null): boolean;
  /** Fired once per run when the miner dies (score already final). */
  onGameOver(score: number): void;
  

  onResume?(): void;
  /** 8-bit SFX hooks (audio.ts); omitted = silent. Mute is handled inside. */
  sfx?: {
    jump(): void;
    pickup(gem: boolean): void;
    gameOver(): void;
  };
}

export interface RunnerGame {
  /** (Re)start a run from zero. Also used for replay. Starting from ambient
   *  keeps the scene (parallax/distance) so the world just "comes alive". */
  start(): void;
  /** Freeze the loop (offscreen / blur). Resume is user-input only. */
  pause(): void;
  /** True while a run is being simulated (running or system-paused). */
  active(): boolean;
  /** Tear down listeners, observers and the rAF loop. */
  destroy(): void;
  

  startAmbient(): void;
  /** Ambient intensity: false = steady jog (idle), true = sprint + mining
   *  sparks (work in flight). No-op outside the ambient phase. */
  setAmbientWork(working: boolean): void;
}

// ─── World tuning (logical art px; one art px ~ 4 CSS px on desktop) ──────────

const GROUND_PAD = 9; // art px between the ground line and the canvas bottom
const SHORT_HOST_HEADROOM = 2; // min art px above the miner's head before we recenter



export function groundFor(viewH: number): number {
  const bottomAnchored = viewH - GROUND_PAD;
  if (bottomAnchored - MINER_H >= SHORT_HOST_HEADROOM) return bottomAnchored;
  return Math.min(viewH - 1, (viewH + MINER_H) / 2);
}
const PLAYER_X = 24; // fixed screen x of the miner
const GRAVITY = 560; // art px / s^2
const JUMP_V = 176; // apex ~27 art px - clears the 17-tall shadowban slab
const SPEED_START = 52;
const SPEED_ACCEL = 1.3; // art px / s per second - smooth ramp
const SPEED_MAX = 108;
const SURVIVAL_SCORE_PER_S = 1;
const COYOTE_S = 0.08;
const JUMP_BUFFER_S = 0.1;
const FIRST_OBSTACLE_AT = 240; // grace distance before the first obstacle

type ObstacleType = 'deadpost' | 'cricket' | 'shadowban';
interface Obstacle {
  type: ObstacleType;
  x: number; // world x of the left edge
  w: number;
  h: number;
  seed: number;
}

type PickupKind = 'heart' | 'repost' | 'comment' | 'gem';
const PICKUP_VALUE: Record<PickupKind, number> = { heart: 1, repost: 2, comment: 3, gem: 10 };
const PICKUP_MAP: Record<PickupKind, readonly string[]> = {
  heart: MAP_HEART,
  repost: MAP_REPOST,
  comment: MAP_COMMENT,
  gem: MAP_GEM,
};
const PICKUP_COLOR: Record<PickupKind, string> = {
  heart: C.red,
  repost: C.green,
  comment: C.blue,
  gem: C.accent,
};
interface Pickup {
  kind: PickupKind;
  x: number; // world x (center)
  y: number; // height of the icon center above the ground line
  bobSeed: number;
}

interface Particle {
  x: number; // screen coords
  y: number;
  vx: number;
  vy: number;
  life: number;
  ttl: number;
  size: number;
  color: string;
}

interface Floater {
  text: string;
  x: number; // screen coords
  y: number;
  life: number;
  ttl: number;
  color: string;
}

interface Ridge {
  x: number;
  w: number;
  h: number;
  ore: boolean; // dosed accent sparkle on this peak
}
interface Tree {
  x: number;
  h: number;
  bush: boolean;
}
interface Cloud {
  x: number;
  y: number;
  w: number;
}

type Phase = 'ready' | 'ambient' | 'running' | 'paused' | 'dying' | 'over';

// Ambient pacing (art px / s): a steady jog at rest, a sprint while work runs.
const AMBIENT_WALK = 24;
const AMBIENT_SPRINT = 88;
const AMBIENT_SPARK_EVERY_S = 0.34;

const rand = (min: number, max: number) => min + Math.random() * (max - min);

// ─── Engine ───────────────────────────────────────────────────────────────────

export function createRunnerGame(canvas: HTMLCanvasElement, opts: RunnerOptions): RunnerGame {
  const ctx = canvas.getContext('2d');
  if (!ctx) {
    // No 2D context (ancient browser) - a no-op game keeps the section functional.
    return {
      start() {},
      pause() {},
      active: () => false,
      destroy() {},
      startAmbient() {},
      setAmbientWork() {},
    };
  }

  // View (recomputed on resize)
  let viewW = 0;
  let viewH = 0;
  let ground = 0;

  function fit(): void {
    const view = fitCanvas(canvas, ctx!);
    if (!view) return;
    viewW = view.viewW;
    viewH = view.viewH;
    ground = groundFor(viewH);
  }

  // Run state
  let phase: Phase = 'ready';
  let raf = 0;
  let lastT = 0;
  let clock = 0; // run time, seconds
  let speed = SPEED_START;
  let distance = 0;
  let scoreF = 0;
  let dieT = 0;
  let shake = 0;

  // Player (h = feet height above the ground line)
  let playerH = 0;
  let playerVy = 0;
  let onGround = true;
  let coyote = 0;
  let jumpBuffer = 0;
  let runAnimT = 0;

  let obstacles: Obstacle[] = [];
  let pickups: Pickup[] = [];
  let particles: Particle[] = [];
  let floaters: Floater[] = [];
  let nextSpawnX = FIRST_OBSTACLE_AT;

   
  let ambientWork = false;
  let ambientSpeed = AMBIENT_WALK;
  let ambientSparkIn = AMBIENT_SPARK_EVERY_S;

  // Nature parallax (world-space per layer, wrapped over loopW)
  let ridgesFar: Ridge[] = [];
  let ridgesNear: Ridge[] = [];
  let trees: Tree[] = [];
  let clouds: Cloud[] = [];
  function loopWidth(): number {
    return Math.max(viewW + 160, 480);
  }
  function seedParallax(): void {
    const loopW = loopWidth();
    ridgesFar = [];
    ridgesNear = [];
    trees = [];
    clouds = [];
    for (let x = -30; x < loopW; x += rand(60, 110)) {
      ridgesFar.push({ x, w: rand(50, 90), h: rand(16, 26), ore: false });
    }
    for (let x = -20; x < loopW; x += rand(90, 160)) {
      ridgesNear.push({ x, w: rand(40, 70), h: rand(9, 16), ore: Math.random() < 0.45 });
    }
    for (let x = 0; x < loopW; x += rand(34, 90)) {
      trees.push({ x, h: rand(7, 13), bush: Math.random() < 0.4 });
    }
    for (let x = 0; x < loopW; x += rand(90, 170)) {
      clouds.push({ x, y: rand(4, 16), w: rand(9, 15) });
    }
  }

  

  function resetRun(preserveScene = false): void {
    clock = 0;
    speed = SPEED_START;
    scoreF = 0;
    dieT = 0;
    shake = 0;
    playerH = 0;
    playerVy = 0;
    onGround = true;
    coyote = 0;
    jumpBuffer = 0;
    runAnimT = 0;
    obstacles = [];
    pickups = [];
    particles = [];
    floaters = [];
    if (!preserveScene) {
      distance = 0;
      seedParallax();
    }
    nextSpawnX = distance + FIRST_OBSTACLE_AT;
  }

  // ── Spawning ──
  function spawnObstacle(atX: number): void {
    const roll = Math.random();
    let obs: Obstacle;
    if (roll < 0.42) {
      obs = { type: 'deadpost', x: atX, w: 15, h: 12, seed: Math.random() };
    } else if (roll < 0.74) {
      obs = { type: 'cricket', x: atX, w: 9, h: 7, seed: Math.random() };
    } else {
      obs = { type: 'shadowban', x: atX, w: 10, h: 17, seed: Math.random() };
    }
    obstacles.push(obs);
    // A late-game second cricket right behind (still one jump clears both).
    if (speed > 84 && obs.type === 'cricket' && Math.random() < 0.35) {
      obstacles.push({ type: 'cricket', x: atX + 14, w: 9, h: 7, seed: Math.random() });
    }
  }

  function spawnPickups(gapStart: number, gapEnd: number): void {
    const roll = Math.random();
    const mid = (gapStart + gapEnd) / 2;
    if (roll < 0.07) {
      pickups.push({ kind: 'gem', x: mid, y: rand(20, 26), bobSeed: Math.random() * 7 });
      return;
    }
    if (roll < 0.45) {
      const kind: PickupKind = Math.random() < 0.6 ? 'heart' : 'repost';
      const y = rand(9, 18);
      for (let i = -1; i <= 1; i++) {
        pickups.push({ kind, x: mid + i * 11, y, bobSeed: Math.random() * 7 });
      }
      return;
    }
    if (roll < 0.72) {
      pickups.push({ kind: 'comment', x: mid, y: rand(10, 22), bobSeed: Math.random() * 7 });
    }
    // else: an empty gap - scarcity keeps pickups feeling earned
  }

  function ensureSpawns(): void {
    while (nextSpawnX < distance + viewW + 60) {
      const gap = rand(115, 190) + speed * 0.35;
      spawnObstacle(nextSpawnX);
      spawnPickups(nextSpawnX + 26, nextSpawnX + gap - 10);
      nextSpawnX += gap;
    }
    obstacles = obstacles.filter((o) => o.x - distance > -50);
    pickups = pickups.filter((p) => p.x - distance > -30);
  }

  // ── Effects ──
  function burst(x: number, y: number, color: string, count: number, force: number): void {
    for (let i = 0; i < count; i++) {
      const a = Math.random() * Math.PI * 2;
      const v = rand(0.3, 1) * force;
      particles.push({
        x,
        y,
        vx: Math.cos(a) * v,
        vy: Math.sin(a) * v - force * 0.4,
        life: 0,
        ttl: rand(0.35, 0.7),
        size: Math.random() < 0.3 ? 2 : 1,
        color,
      });
    }
  }

  function dust(x: number, y: number): void {
    for (let i = 0; i < 4; i++) {
      particles.push({
        x: x + rand(-4, 4),
        y: y - rand(0, 2),
        vx: rand(-12, 4),
        vy: rand(-15, -5),
        life: 0,
        ttl: rand(0.2, 0.4),
        size: 1,
        color: C.muted2,
      });
    }
  }

  function addFloater(text: string, x: number, y: number, color: string): void {
    floaters.push({ text, x, y, life: 0, ttl: 0.8, color });
  }

  // ── Input ──
  function jumpPressed(): void {
    if (phase === 'paused') {
      resume();
      return;
    }
    if (phase !== 'running') return;
    jumpBuffer = JUMP_BUFFER_S;
  }

  function onPointerDown(e: PointerEvent): void {
    if (phase === 'running' || phase === 'paused') {
      e.preventDefault();
      jumpPressed();
    }
  }

  function canvasInViewport(): boolean {
    const r = canvas.getBoundingClientRect();
    return r.bottom > 0 && r.top < window.innerHeight;
  }

  function onKeyDown(e: KeyboardEvent): void {
    // 'dying' is included so a Space hammered right at the death moment never
    // falls through to the browser's page-scroll default (QA round 2 bug): the
    // run->over transition must not drop the key capture. The section owns the
    // 'over' phase (Space = restart while the strip is in the viewport).
    if (phase !== 'running' && phase !== 'paused' && phase !== 'dying') return;
    // A game auto-paused by scrolling away must not swallow Space either:
    // offscreen, the key stays the browser's normal page scroll.
    if (phase === 'paused' && !canvasInViewport()) return;
    // Space on a focused button/link/input keeps its native activation.
    if (isInteractiveEventTarget(e.target)) return;
    // An embedding host may scope the capture further (e.g. focus inside the
    // console only) - outside it the key stays the browser's default.
    if (opts.captureKeys && !opts.captureKeys(e.target)) return;
    if (e.code === 'Space' || e.code === 'ArrowUp' || e.code === 'KeyW') {
      e.preventDefault();
      if (!e.repeat && phase !== 'dying') jumpPressed();
    }
  }

  function onBlurOrHide(): void {
    if (phase === 'running') pause();
  }
  function onVisibility(): void {
    if (document.visibilityState === 'hidden') {
      onBlurOrHide();
      // Ambient burns zero frames in a hidden tab; it resumes on return.
      if (phase === 'ambient' && raf) {
        cancelAnimationFrame(raf);
        raf = 0;
      }
    } else if (phase === 'ambient' && !raf && !opts.reducedMotion) {
      startLoop();
    }
  }

  // ── Simulation ──
  function step(dt: number): void {
    clock += dt;
    speed = Math.min(SPEED_MAX, speed + SPEED_ACCEL * dt);
    distance += speed * dt;
    scoreF += SURVIVAL_SCORE_PER_S * dt;
    runAnimT += dt * (speed / 9);

    // Jump physics
    coyote = onGround ? COYOTE_S : Math.max(0, coyote - dt);
    jumpBuffer = Math.max(0, jumpBuffer - dt);
    if (jumpBuffer > 0 && (onGround || coyote > 0)) {
      playerVy = JUMP_V;
      onGround = false;
      coyote = 0;
      jumpBuffer = 0;
      dust(PLAYER_X + 6, ground);
      opts.sfx?.jump();
    }
    if (!onGround) {
      playerVy -= GRAVITY * dt;
      playerH += playerVy * dt;
      if (playerH <= 0) {
        playerH = 0;
        playerVy = 0;
        onGround = true;
        dust(PLAYER_X + 6, ground);
      }
    }

    ensureSpawns();

    // Player hitbox (screen coords, forgiving inset)
    const pLeft = PLAYER_X + 5;
    const pRight = PLAYER_X + MINER_W - 3;
    const pBottom = ground - playerH;
    const pTop = pBottom - (MINER_H - 4);

    // Obstacle collisions
    for (const o of obstacles) {
      const hop = o.type === 'cricket' ? Math.abs(Math.sin(clock * 6 + o.seed * 10)) * 5 : 0;
      const left = o.x - distance + 1;
      const right = left + o.w - 2;
      const bottom = ground - hop;
      const top = bottom - o.h + 1;
      if (pRight > left && pLeft < right && pBottom > top && pTop < bottom) {
        die();
        return;
      }
    }

    // Pickups
    for (const p of pickups) {
      const px = p.x - distance;
      const py = ground - p.y + Math.sin(clock * 3 + p.bobSeed) * 1.5;
      if (px > pLeft - 5 && px < pRight + 5 && py > pTop - 5 && py < pBottom + 5) {
        p.x = -1e9; // consumed (culled next frame)
        const value = PICKUP_VALUE[p.kind];
        scoreF += value;
        burst(px, py, PICKUP_COLOR[p.kind], p.kind === 'gem' ? 16 : 8, 42);
        addFloater(`+${value}`, px, py - 7, PICKUP_COLOR[p.kind]);
        opts.sfx?.pickup(p.kind === 'gem');
      }
    }

    stepEffects(dt);
  }

   
  function stepAmbient(dt: number): void {
    clock += dt;
    const target = ambientWork ? AMBIENT_SPRINT : AMBIENT_WALK;
    ambientSpeed += (target - ambientSpeed) * Math.min(1, dt * 2.5);
    distance += ambientSpeed * dt;
    runAnimT += dt * (ambientSpeed / 9);
    if (ambientWork) {
      ambientSparkIn -= dt;
      if (ambientSparkIn <= 0) {
        ambientSparkIn = AMBIENT_SPARK_EVERY_S * rand(0.8, 1.4);
        burst(PLAYER_X + 11, ground - 5, Math.random() < 0.6 ? C.amber : C.accent, 4, 34);
      }
    }
    stepEffects(dt);
  }

  function stepEffects(dt: number): void {
    for (const pt of particles) {
      pt.life += dt;
      pt.x += pt.vx * dt;
      pt.y += pt.vy * dt;
      pt.vy += 110 * dt;
    }
    particles = particles.filter((pt) => pt.life < pt.ttl);
    for (const f of floaters) {
      f.life += dt;
      f.y -= dt * 12;
    }
    floaters = floaters.filter((f) => f.life < f.ttl);
    shake = Math.max(0, shake - dt * 2.4);
  }

  function die(): void {
    phase = 'dying';
    dieT = 0;
    if (!opts.reducedMotion) shake = 1;
    burst(PLAYER_X + 8, ground - playerH - 8, C.accent, 14, 60);
    burst(PLAYER_X + 8, ground - playerH - 8, C.text, 10, 48);
    opts.sfx?.gameOver();
  }

  // ── Painting ──
  function paintNature(): void {
    const loopW = loopWidth();
    const wrap = (worldX: number, factor: number, itemW: number): number => {
      let x = (worldX - distance * factor) % loopW;
      if (x < -itemW) x += loopW;
      return x;
    };

    // Clouds: slowest layer + a gentle self-drift
    ctx!.fillStyle = C.surface2;
    for (const cl of clouds) {
      const x = wrap(cl.x + clock * 1.2, 0.06, cl.w + 6);
      const y = Math.round(cl.y);
      ctx!.fillRect(Math.round(x) + 2, y, cl.w - 4, 1);
      ctx!.fillRect(Math.round(x), y + 1, cl.w, 2);
      ctx!.fillRect(Math.round(x) + 3, y + 3, cl.w - 6, 1);
    }

    // Far ridge (fills to the ground line - reads as a horizon wall)
    ctx!.fillStyle = C.surface;
    for (const r of ridgesFar) {
      const x = wrap(r.x, 0.12, r.w);
      ctx!.beginPath();
      ctx!.moveTo(Math.round(x), ground);
      ctx!.lineTo(Math.round(x + r.w * 0.45), ground - r.h);
      ctx!.lineTo(Math.round(x + r.w), ground);
      ctx!.closePath();
      ctx!.fill();
    }

    // Near ridge (lighter, faster) + dosed accent ore sparkles on some peaks
    ctx!.fillStyle = C.surface2;
    for (const r of ridgesNear) {
      const x = wrap(r.x, 0.22, r.w);
      ctx!.beginPath();
      ctx!.moveTo(Math.round(x), ground);
      ctx!.lineTo(Math.round(x + r.w * 0.5), ground - r.h);
      ctx!.lineTo(Math.round(x + r.w), ground);
      ctx!.closePath();
      ctx!.fill();
    }
    ctx!.fillStyle = C.accent;
    ctx!.globalAlpha = 0.55;
    for (const r of ridgesNear) {
      if (!r.ore) continue;
      const x = wrap(r.x, 0.22, r.w);
      ctx!.fillRect(Math.round(x + r.w * 0.5), Math.round(ground - r.h + 3), 1, 1);
    }
    ctx!.globalAlpha = 1;

    // Treeline: pixel pines + bushes just behind the ground plane
    for (const t of trees) {
      const x = Math.round(wrap(t.x, 0.4, 10));
      const h = Math.round(t.h);
      if (t.bush) {
        ctx!.fillStyle = C.surface3;
        ctx!.fillRect(x, ground - 3, 7, 3);
        ctx!.fillRect(x + 1, ground - 4, 5, 1);
      } else {
        ctx!.fillStyle = C.surface3;
        for (let i = 0; i < h - 2; i++) {
          const half = Math.max(1, Math.round(((h - 2 - i) / (h - 2)) * 3));
          ctx!.fillRect(x + 3 - half, ground - 2 - (h - 2) + i, half * 2 + 1, 1);
        }
        ctx!.fillStyle = C.borderStrong;
        ctx!.fillRect(x + 3, ground - 2, 1, 2);
      }
    }
  }

  function paintGround(): void {
    // Continuous ground line, edge to edge (full-bleed strip)
    ctx!.fillStyle = C.borderStrong;
    ctx!.fillRect(0, Math.round(ground), viewW, 1);
    // Scrolling dust ticks under the line
    ctx!.fillStyle = C.border;
    for (let i = 0; i < 16; i++) {
      const seg = (i * 71 - distance * 1.1) % (viewW + 30);
      const x = seg < -15 ? seg + viewW + 30 : seg;
      ctx!.fillRect(Math.round(x), Math.round(ground) + 3 + ((i * 13) % 4), 4 + ((i * 7) % 5), 1);
    }
  }

  function paintObstacle(o: Obstacle): void {
    const x = Math.round(o.x - distance);
    if (o.type === 'deadpost') {
      const y = Math.round(ground - o.h);
      ctx!.fillStyle = C.surface;
      ctx!.fillRect(x, y, o.w, o.h);
      ctx!.strokeStyle = C.borderStrong;
      ctx!.lineWidth = 1;
      ctx!.strokeRect(x + 0.5, y + 0.5, o.w - 1, o.h - 1);
      ctx!.fillStyle = C.muted2;
      ctx!.fillRect(x + 2, y + 2, 3, 3); // avatar
      ctx!.fillRect(x + 6, y + 3, o.w - 8, 1); // name line
      ctx!.fillRect(x + 2, y + 7, o.w - 4, 1); // body line
      // 0-engagement row, all red: obstacles share one hostile accent family.
      ctx!.fillStyle = C.red;
      ctx!.fillRect(x + 2, y + o.h - 3, 2, 2);
      ctx!.fillRect(x + 6, y + o.h - 4, 1, 3);
      ctx!.fillRect(x + 5, y + o.h - 4, 1, 1);
      ctx!.fillRect(x + 5, y + o.h - 2, 1, 1);
    } else if (o.type === 'cricket') {
      const hop = Math.abs(Math.sin(clock * 6 + o.seed * 10)) * 5;
      drawMap(ctx!, MAP_CRICKET, CRICKET_PALETTE, x, ground - hop - 6);
    } else {
      // shadowban block: dark slab with hatching, a closed eye and the strike
      const y = Math.round(ground - o.h);
      ctx!.fillStyle = C.surface2;
      ctx!.fillRect(x, y, o.w, o.h);
      ctx!.strokeStyle = C.borderStrong;
      ctx!.strokeRect(x + 0.5, y + 0.5, o.w - 1, o.h - 1);
      ctx!.fillStyle = C.borderStrong;
      for (let hy = y + 2; hy < y + o.h - 2; hy += 3) {
        ctx!.fillRect(x + 2 + ((hy - y) % 4), hy, 2, 1);
      }
      ctx!.fillStyle = C.muted;
      ctx!.fillRect(x + 2, y + 5, o.w - 4, 1); // closed eye
      ctx!.fillStyle = C.red;
      ctx!.fillRect(x + 2, y + 9, o.w - 4, 1); // the strike
    }
  }

  function paintPlayer(): void {
    const bottom = ground - playerH;
    const top = bottom - MINER_H;
    let map = MINER_JUMP;
    if (onGround && phase !== 'dying') {
      const frame = Math.floor(runAnimT) % 3;
      map = frame === 0 ? MINER_RUN_1 : frame === 1 ? MINER_RUN_2 : MINER_RUN_3;
    }
    const bob = onGround ? (Math.floor(runAnimT) % 2 === 0 ? 0 : 1) : 0;
    drawMap(ctx!, map, MINER_PALETTE, PLAYER_X, top + bob);
  }

  function paintEffects(): void {
    for (const pt of particles) {
      ctx!.globalAlpha = Math.max(0, 1 - pt.life / pt.ttl);
      ctx!.fillStyle = pt.color;
      ctx!.fillRect(Math.round(pt.x), Math.round(pt.y), pt.size, pt.size);
    }
    ctx!.globalAlpha = 1;
    for (const f of floaters) {
      const a = Math.max(0, 1 - f.life / f.ttl);
      ctx!.globalAlpha = a;
      ctx!.fillStyle = f.color;
      ctx!.font = 'bold 4px ui-monospace, SFMono-Regular, Menlo, monospace';
      ctx!.textAlign = 'left';
      ctx!.fillText(f.text, Math.round(f.x), Math.round(f.y));
    }
    ctx!.globalAlpha = 1;
    ctx!.textAlign = 'left';
  }

  function paintHud(): void {
    const score = String(Math.floor(scoreF)).padStart(3, '0');
    const right = viewW - 6 - (opts.hudInsetRight ?? 0);
    ctx!.font = 'bold 5px ui-monospace, SFMono-Regular, Menlo, monospace';
    ctx!.textAlign = 'right';
    ctx!.fillStyle = C.muted;
    ctx!.fillText(opts.strings.score, right - 16, 9);
    ctx!.fillStyle = C.text;
    ctx!.fillText(score, right, 9);
    ctx!.textAlign = 'left';
  }

  function paintPausedOverlay(): void {
    ctx!.fillStyle = 'rgba(0, 0, 0, 0.62)'; // --bg at 62%
    ctx!.fillRect(0, 0, viewW, viewH);
    ctx!.textAlign = 'center';
    ctx!.fillStyle = C.text;
    ctx!.font = 'bold 7px ui-monospace, SFMono-Regular, Menlo, monospace';
    ctx!.fillText(opts.strings.paused, viewW / 2, viewH / 2 - 3);
    ctx!.fillStyle = C.muted;
    ctx!.font = '4px ui-monospace, SFMono-Regular, Menlo, monospace';
    ctx!.fillText(opts.strings.resumeHint, viewW / 2, viewH / 2 + 6);
    ctx!.textAlign = 'left';
  }

  function paint(): void {
    ctx!.save();
    // Transparent base: the full-bleed strip blends with the page background.
    ctx!.clearRect(0, 0, viewW, viewH);
    if (shake > 0) {
      ctx!.translate(Math.round(rand(-1, 1) * 3 * shake), Math.round(rand(-1, 1) * 2 * shake));
    }
    paintNature();
    paintGround();
     
    if (phase === 'ambient') {
      paintPlayer();
      paintEffects();
      ctx!.restore();
      return;
    }
    for (const o of obstacles) {
      if (o.x - distance < viewW + 20) paintObstacle(o);
    }
    for (const p of pickups) {
      const px = p.x - distance;
      if (px < -8 || px > viewW + 8) continue;
      const py = ground - p.y + Math.sin(clock * 3 + p.bobSeed) * 1.5;
      // Warm pulsing glow: collectibles read unmistakably positive (QA round 2).
      const pulse = 0.16 + 0.07 * Math.sin(clock * 5 + p.bobSeed);
      const glow = ctx!.createRadialGradient(px, py, 0.5, px, py, 8);
      glow.addColorStop(0, PICKUP_COLOR[p.kind]);
      glow.addColorStop(1, 'rgba(0, 0, 0, 0)');
      ctx!.globalAlpha = pulse;
      ctx!.fillStyle = glow;
      ctx!.fillRect(px - 8, py - 8, 16, 16);
      ctx!.globalAlpha = 1;
      drawMap(ctx!, PICKUP_MAP[p.kind], PICKUP_PALETTE, px - 4, py - 3);
    }
    paintPlayer();
    paintEffects();
    paintHud();
    ctx!.restore();
    if (phase === 'paused') paintPausedOverlay();
  }

  // ── Loop ──
  function loop(t: number): void {
    raf = requestAnimationFrame(loop);
    const dt = Math.min(0.05, Math.max(0, (t - lastT) / 1000));
    lastT = t;
    if (phase === 'ambient') {
      stepAmbient(dt);
    }
    if (phase === 'running') {
      step(dt);
      // die() may flip the phase mid-step
    }
    if (phase === 'dying') {
      dieT += dt;
      stepEffects(dt);
      if (dieT > 0.55) {
        phase = 'over';
        cancelAnimationFrame(raf);
        raf = 0;
        paint();
        opts.onGameOver(Math.floor(scoreF));
        return;
      }
    }
    paint();
  }

  function startLoop(): void {
    if (raf) cancelAnimationFrame(raf);
    lastT = performance.now();
    raf = requestAnimationFrame(loop);
  }

  function pause(): void {
    if (phase !== 'running') return;
    phase = 'paused';
    cancelAnimationFrame(raf);
    raf = 0;
    paint(); // static frame + overlay; zero rAF while paused
  }

  function resume(): void {
    if (phase !== 'paused') return;
    phase = 'running';
    startLoop();
    opts.onResume?.();
  }

  function start(): void {
    fit();
    // From ambient the world is preserved: obstacles simply start spawning in
     
    // replays keep the full reseed (fresh random layout) as before.
    resetRun(phase === 'ambient');
    phase = 'running';
    startLoop();
  }

  function startAmbient(): void {
    if (phase === 'ambient') return;
    fit();
    // From a run/over the scenery persists (the world quietly keeps rolling);
    // the very first ambient seeds it.
    resetRun(phase !== 'ready');
    ambientSpeed = AMBIENT_WALK;
    ambientSparkIn = AMBIENT_SPARK_EVERY_S;
    phase = 'ambient';
    if (opts.reducedMotion) {
      cancelAnimationFrame(raf);
      raf = 0;
      paint(); // one static frame; state flips re-paint via setAmbientWork
      return;
    }
    startLoop();
  }

  function setAmbientWork(working: boolean): void {
    ambientWork = working;
    if (phase === 'ambient' && opts.reducedMotion) paint();
  }

  // ── Wiring ──
  canvas.addEventListener('pointerdown', onPointerDown);
  window.addEventListener('keydown', onKeyDown);
  window.addEventListener('blur', onBlurOrHide);
  document.addEventListener('visibilitychange', onVisibility);
  const ro =
    typeof ResizeObserver !== 'undefined'
      ? new ResizeObserver(() => {
          fit();
          // Any loop-less phase repaints at the new size (paused / over / a
          // static or hidden ambient); animated phases repaint next frame.
          if (!raf && phase !== 'ready') paint();
        })
      : null;
  ro?.observe(canvas);
  fit();

  return {
    start,
    pause,
    active: () => phase === 'running' || phase === 'paused',
    startAmbient,
    setAmbientWork,
    destroy() {
      cancelAnimationFrame(raf);
      raf = 0;
      phase = 'over';
      canvas.removeEventListener('pointerdown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('blur', onBlurOrHide);
      document.removeEventListener('visibilitychange', onVisibility);
      ro?.disconnect();
    },
  };
}
