// dev-hush - the "Controluce" working scene.
//
// No sky: a sun sets on the terminal's own background behind a faint low skyline, and the
// horizon glows only near it. WALL-E chases EVE as dark silhouettes whose sun-facing edge
// catches a warm rim, brighter the closer they are to the sun; only the seedling and EVE's
// eyes keep their colour. They ping-pong across the band; at each end EVE turns first and
// hops over WALL-E.
//
// The scene comes in layers, so that the terminal can hold it (see ../working-scene.ts):
// one opaque backdrop painted over `bg`, the terminal background, so the band has no
// visible edge, and one transparent sprite per actor. An actor's sprite is its pose at a
// time, centred; where it stands at that time is a separate answer. Every motion repeats
// with BACKLIT_PERIOD_S, so a pose and a position depend only on the time within the loop.
import { WALL_E_BOB_LENGTH, drawEve, drawWallE } from "./characters.ts";
import { type Canvas, Painter, type Rgb, hash, lerp, mix } from "./paint.ts";

// rose-pine-moon accents, matching dev's footer.
const LOVE: Rgb = [235, 111, 146];
const GOLD: Rgb = [246, 193, 119];
const ROSE: Rgb = [234, 154, 151];
const SHADOW: Rgb = [20, 18, 32];
const RIM = mix(GOLD, ROSE, 0.3);
/** One full there-and-back cycle, in seconds. */
export const BACKLIT_PERIOD_S = 20;
const SUN_X = 0.68;
const HORIZON = 0.93;
/** How far WALL-E trails EVE, in seconds. */
const CHASE_GAP_S = 1.6;
/** EVE bobs this many times per cycle. A whole number, so the bob closes the loop. */
const EVE_BOBS = 7;

export type BacklitActor = "wall-e" | "eve";
/** The actors, back to front. */
export const BACKLIT_ACTORS: readonly BacklitActor[] = ["wall-e", "eve"];
/**
 * Half a sprite's width in local units. Everything an actor paints stays within it at any
 * time: the turn, the lean of the hop, the rim light and the thruster glow.
 */
const HALF_WIDTH: Record<BacklitActor, number> = { "wall-e": 49, eve: 29 };

/** Pixels per local unit for a full-size character in a band of height H. */
const nearScale = (H: number): number => (0.8 * H) / 92;

/** Width in pixels of an actor's sprite in a band of height H; the sprite is as high as the band. */
export const backlitSpriteWidth = (actor: BacklitActor, H: number): number => 2 * Math.ceil(HALF_WIDTH[actor] * nearScale(H));

type Towers = { W: number; base: number; spacing: number; minH: number; maxH: number; color: Rgb; seed: number };

/** A row of tower silhouettes with ragged tops along `base`, repeating every `spacing` px. */
function towers(p: Painter, { W, base, spacing, minH, maxH, color, seed }: Towers): void {
  const last = Math.ceil(W / spacing) + 1;
  const p0: [number, number] = [0, base + 2];
  const p1: [number, number] = [0, base + 2];
  const p2: [number, number] = [0, 0];
  const p3: [number, number] = [0, 0];
  const p4: [number, number] = [0, 0];
  const pts = [p0, p1, p2, p3, p4] as const;
  for (let i = -1; i <= last; i += 1) {
    if (hash(seed + i * 3.1) < 0.12) continue;
    const width = spacing * lerp(0.45, 0.95, hash(seed + i * 5.7));
    const x = i * spacing + spacing * 0.3 * hash(seed + i * 1.3);
    const h = lerp(minH, maxH, hash(seed + i * 7.9));
    const tilt = (hash(seed + i * 2.2) - 0.5) * width * 0.25;
    p0[0] = x;
    p1[0] = x + width;
    p2[0] = x + width;
    p2[1] = base - h + tilt;
    p3[0] = x + width * 0.5;
    p3[1] = base - h - width * 0.06;
    p4[0] = x;
    p4[1] = base - h - tilt;
    p.poly(pts, color);
  }
}

/** Static background, sun, skyline and horizon over `bg`. Painted once per size and background. */
export function paintBacklitBackdrop(canvas: Canvas, bg: Rgb): void {
  const p = new Painter(canvas);
  const { width: W, height: H, data } = canvas;
  const horizon = HORIZON * H;
  const sunX = W * SUN_X;
  canvas.fillSolid(0, H, bg);
  // Low glow, then the disc, half sunk.
  p.circle(sunX, horizon, H * 0.5, mix(bg, LOVE, 0.5), { alpha: 0.35, soft: H * 1.1 });
  p.circle(sunX, horizon, H * 0.26, mix(GOLD, ROSE, 0.35));
  // A low skyline in barely-there ink, so the sun sets behind something.
  towers(p, { W, base: horizon, spacing: H * 0.75, minH: H * 0.08, maxH: H * 0.26, color: mix(bg, LOVE, 0.12), seed: 71 });
  // Everything below the horizon is the terminal again; the horizon glows only near the sun.
  canvas.fillSolid(horizon, H, bg);
  const line = Math.max(1, Math.round(H / 120));
  const glow = mix(GOLD, ROSE, 0.4);
  const [bgR, bgG, bgB] = bg;
  const [glR, glG, glB] = glow;
  const invSpan = 1 / (W * 0.22);
  for (let y = Math.round(horizon); y < Math.round(horizon) + line && y < H; y += 1) {
    let o = y * W * 3;
    for (let x = 0; x < W; x += 1, o += 3) {
      const d = (x - sunX) * invSpan;
      const t = 0.85 * Math.exp(-(d * d));
      data[o] = Math.round(bgR + (glR - bgR) * t);
      data[o + 1] = Math.round(bgG + (glG - bgG) * t);
      data[o + 2] = Math.round(bgB + (glB - bgB) * t);
    }
  }
}

type Stance = { x: number; travel: number; facing: number; squash: number };

const LEG_S = BACKLIT_PERIOD_S / 2;
const PHASE_SCALE = Math.PI / LEG_S;
const EVE_TIME_OFFSET = LEG_S * 0.15;
const WALL_E_TIME_OFFSET = EVE_TIME_OFFSET - CHASE_GAP_S;

function actorXAt(time: number, margin: number, run: number): number {
  const tt = ((time % BACKLIT_PERIOD_S) + BACKLIT_PERIOD_S) % BACKLIT_PERIOD_S;
  return margin + run * (0.5 - 0.5 * Math.cos(PHASE_SCALE * tt));
}

function stanceAt(time: number, margin: number, run: number, invSN: number, stride: number): Stance {
  const tt = ((time % BACKLIT_PERIOD_S) + BACKLIT_PERIOD_S) % BACKLIT_PERIOD_S;
  const phase = PHASE_SCALE * tt;
  const legs = Math.floor(tt / LEG_S);
  const x = margin + run * (0.5 - 0.5 * Math.cos(phase));
  const legStart = legs % 2 === 0 ? margin : margin + run;
  const sin = Math.sin(phase);
  return {
    x,
    travel: (legs * run + Math.abs(x - legStart)) * invSN * stride,
    facing: sin >= 0 ? 1 : -1,
    squash: 0.14 + 0.86 * Math.abs(sin) ** 0.6,
  };
}

/** Both actors at time `t` seconds in a W by H band: where they stand and how high EVE hops. */
function stage(t: number, W: number, H: number): { "wall-e": Stance; eve: Stance; hop: number } {
  const sN = nearScale(H);
  const invSN = 1 / sN;
  // The widest sprite still fits inside the band where the actors turn.
  const margin = backlitSpriteWidth("wall-e", H) / 2;
  const run = Math.max(0, W - 2 * margin);
  // WALL-E's body bobs with the distance covered. Stretch that distance by a hair so that a
  // cycle covers a whole number of bobs and the last pose leads into the first.
  const lap = 2 * run * invSN;
  const stride = lap > 0 ? (Math.max(1, Math.round(lap / WALL_E_BOB_LENGTH)) * WALL_E_BOB_LENGTH) / lap : 1;
  const eve = stanceAt(t + EVE_TIME_OFFSET, margin, run, invSN, stride);
  const wall = stanceAt(t + WALL_E_TIME_OFFSET, margin, run, invSN, stride);
  const apart = (eve.x - wall.x) / (46 * sN);
  const meet = eve.facing !== wall.facing ? Math.exp(-apart * apart) : 0;
  return { "wall-e": wall, eve, hop: 34 * meet };
}

/** Both actors' centre x at time `t` seconds, in pixels from the left of a W by H band. */
export function backlitActorPositions(
  t: number,
  W: number,
  H: number,
  out?: Record<BacklitActor, number>,
): Record<BacklitActor, number> {
  const margin = backlitSpriteWidth("wall-e", H) / 2;
  const run = Math.max(0, W - 2 * margin);
  const wallX = actorXAt(t + WALL_E_TIME_OFFSET, margin, run);
  const eveX = actorXAt(t + EVE_TIME_OFFSET, margin, run);
  if (out) {
    out["wall-e"] = wallX;
    out.eve = eveX;
    return out;
  }
  return { "wall-e": wallX, eve: eveX };
}

/** The x of an actor's centre at time `t` seconds, in pixels from the left of a W by H band. */
export function backlitActorX(actor: BacklitActor, t: number, W: number, H: number): number {
  const margin = backlitSpriteWidth("wall-e", H) / 2;
  const run = Math.max(0, W - 2 * margin);
  return actorXAt(t + (actor === "eve" ? EVE_TIME_OFFSET : WALL_E_TIME_OFFSET), margin, run);
}

/**
 * Paint an actor's pose at time `t` seconds into `sprite`, a cleared transparent canvas
 * backlitSpriteWidth wide and H high, for a W by H band. The actor is centred, whatever its x.
 */
export function paintBacklitActor(sprite: Canvas, actor: BacklitActor, t: number, W: number, H: number): void {
  const p = new Painter(sprite);
  const sN = nearScale(H);
  const groundY = HORIZON * H;
  const sunX = W * SUN_X;
  const { [actor]: who, hop } = stage(t, W, H);
  const x = sprite.width / 2;
  const r = Math.max(1, H / 110);
  const near = Math.exp(-(((who.x - sunX) / (W * 0.45)) ** 2));
  const rimDx = (Math.sign(sunX - who.x) || 1) * r;
  const rimDy = -r * 0.6;
  const eveY = actor === "eve" ? groundY - (16 + 3 * Math.sin((2 * Math.PI * EVE_BOBS * t) / BACKLIT_PERIOD_S) + hop) * sN : 0;
  const eveLean = actor === "eve" ? 0.14 * who.squash - hop * 0.004 * who.facing : 0;

  // Rim light first: the silhouette once in RIM, nudged toward the sun; then the body over it.
  for (let pass = 0; pass < 2; pass += 1) {
    p.save();
    let dx = 0;
    let dy = 0;
    if (pass === 0) {
      p.style.flat = RIM;
      p.style.opacity = 0.35 + 0.65 * near;
      dx = rimDx;
      dy = rimDy;
    } else {
      p.style.silhouette = SHADOW;
    }
    if (actor === "wall-e") {
      drawWallE(p, { x: x + dx, y: groundY + dy, s: sN, facing: who.facing, squash: who.squash, travel: who.travel });
    } else {
      drawEve(p, {
        x: x + dx,
        y: eveY + dy,
        s: sN,
        facing: who.facing,
        squash: who.squash,
        lean: eveLean,
      });
    }
    p.restore();
  }
}
