// dev-hush - animated working presentation.
//
// Widget lifecycle adapted from the Firstmate project's Calm implementation.
// Copyright (c) 2026 Kun Chen. MIT License - see the LICENSE file in this directory.
//
// Hush replaces Pi's stock working row with a four-row Kitty-graphics scene (see
// ./scene/backlit.ts) while one logical agent run is active. This module owns the
// tick clock, the session-scoped freeze/resume state, the band lines Pi renders,
// the Kitty commands that animate the band, and the temporary TUI widget.
// ../index.ts owns when the presentation is installed and removed, and stays the
// sole caller of setWorkingVisible().
//
// Transport (tuned for Rex on macOS + Pi fullscreen TuiAltScreen, see dev ADR 0008):
// - The backdrop is one opaque image placed through Pi's renderImage() so Pi registers its
//   metadata, reuses placements (`a=p`) on row shifts and overlays, and keeps uploaded
//   images alive across fullscreen redraws by using `a=d,d=a` instead of `CSI 2 J`.
// - Each actor is a small transparent image whose frames are its poses, twelve per second
//   of the loop, staggered across ticks so two actors never rasterize on the same tick.
//   A pose is painted, compressed, and cached the first time it is shown; after one loop
//   nothing is painted or uploaded again.
// - Offscreen uploads (`a=t`, `a=f`) are emitted BEFORE synchronized output (`CSI ? 2026 h/l`)
//   so Rex never holds RenderHold open across multi-chunk zlib payloads. Only visible state
//   updates (`a=a`, `a=p`) sit inside `CSI ? 2026 h/l`, and `a=p` is skipped when an actor's
//   cell/pixel coordinates did not change.
// - While the widget is mounted, Pi's `a=d,d=a` redraws that re-place the backdrop atomically
//   re-place the actors inside the same synchronized frame so actors never blink out.
// - The widget scheduler is deadline-paced against wall-clock time (`performance.now()`) with
//   catch-up across event-loop stalls so the scene stays locked to 60.0 Hz instead of drifting
//   or running in slow motion while Pi/dev work on the main thread.
import { performance } from "node:perf_hooks";
import { deflateSync } from "node:zlib";
import {
  type Component,
  type TUI,
  type TerminalColors,
  allocateImageId,
  getCapabilities,
  getCellDimensions,
  isViewportTUI,
  renderImage,
} from "@earendil-works/pi-tui";
import {
  BACKLIT_ACTORS,
  BACKLIT_PERIOD_S,
  type BacklitActor,
  backlitActorPositions,
  backlitSpriteWidth,
  paintBacklitActor,
  paintBacklitBackdrop,
} from "./scene/backlit.ts";
import { Canvas, type Rect, type Rgb } from "./scene/paint.ts";

export const HUSH_WORKING_SCENE_WIDGET_KEY = "dev-hush-working-scene";
/** Band height in terminal rows. */
export const HUSH_WORKING_SCENE_ROWS = 4;
/** Positions shown per second. Scene time derives from ticks, so this only changes smoothness. */
const TICKS_PER_SECOND = 60;
const FRAME_INTERVAL_MS = 1000 / TICKS_PER_SECOND;
/** Nominal scheduler period in whole milliseconds. */
export const HUSH_WORKING_SCENE_TICK_MS = Math.round(FRAME_INTERVAL_MS);
/** Ticks after which the scene repeats. */
export const HUSH_WORKING_SCENE_LOOP_TICKS = BACKLIT_PERIOD_S * TICKS_PER_SECOND;
/** Ticks an actor holds one pose: twelve poses per second. */
const TICKS_PER_POSE = TICKS_PER_SECOND / 12;
/** Maximum wall-clock stall (in ticks) caught up in one step before re-anchoring the clock. */
const MAX_CATCHUP_TICKS = TICKS_PER_SECOND;
/**
 * Total bytes of image and animation-frame storage the working scene may ask Rex to hold,
 * each frame counted as Rex stores it: the whole image at four bytes per pixel. Rex enforces
 * a 128 MiB per-terminal limit across all images, so keeping backdrop + both actors within
 * 96 MiB leaves headroom for header and inline images without eviction.
 */
const FRAME_STORAGE_BUDGET = 96 * 1024 * 1024;

const KITTY_CHUNK = 4096;
const SYNC_BEGIN = "\u001b[?2026h";
const SYNC_END = "\u001b[?2026l";
const DELETE_ALL_PLACEMENTS = "\u001b_Ga=d,d=a,q=2\u001b\\";
const DELETE_ALL_IMAGES = "\u001b_Ga=d,d=A,q=2\u001b\\";
const ERASE_DISPLAY = "\u001b[2J";
/** How long the initial widget waits for the terminal's colours before painting over FALLBACK_BACKGROUND. */
const BACKGROUND_QUERY_MS = 300;
/** For a terminal that does not report its background (OSC 11). */
const FALLBACK_BACKGROUND: Rgb = [0, 0, 0];

export type HushWorkingSceneAnimation = {
  /** The band's lines for `width`, stable while the size and background are unchanged. [] when nothing can be drawn. */
  render(width: number): string[];
  /** True once a terminal background (reported or fallback) has been recorded. */
  hasBackground(): boolean;
  /**
   * Record the terminal background to paint over; undefined when the terminal did not report
   * one, which keeps an earlier answer or falls back to black. True when the band must be
   * rendered again.
   */
  setBackground(reported: Rgb | undefined): boolean;
  /**
   * Advance `steps` scheduler ticks (default 1) and return the Kitty commands that show the
   * resulting tick: offscreen uploads (`a=t`/`a=f`) before synchronized output, then frame
   * selection (`a=a`) and placement updates (`a=p`) inside `CSI ? 2026 h/l`. Undefined while
   * no band is active (time then stands still) or when nothing changed on this tick.
   */
  tick(steps?: number): string | undefined;
  /** True when the scene has an active band ready to tick. */
  isActive(): boolean;
  /** Current `a=p` commands for every uploaded actor, used to restore actors atomically after `a=d,d=a`. */
  placements(): string;
  /** Placements were deleted externally: re-emit `a=p` on the next tick even if positions did not change. */
  forgetPlacements(): void;
  /** The terminal freed the actor images: re-send them from cache on subsequent ticks. */
  forgetActors(): void;
  /** Hide between turns: delete placements (`d=i`) while keeping uploaded images and frames hot. */
  hide(): string;
  /** Freeze and free terminal storage (`d=I`), keeping compressed frame payloads cached in memory. */
  release(): string;
  /** Restore t = 0 for a new session. */
  reset(): void;
  /** Current tick count, exposed for deterministic assertions. */
  ticks(): number;
  /** Kitty image id of the backdrop, used to verify upload retention in fullscreen TUI. */
  backdropId(): number;
};

/** The backdrop as rendered: its size in columns and in canvas pixels, and the lines Pi places it with. */
type Band = { width: number; widthPx: number; heightPx: number; pxPerPoint: number; cellPx: number; lines: string[] };
type CachedDelta = { rect: Rect; base64: string };
/** One actor's image: `frames` maps poses held by the terminal to frame numbers; compressed caches survive re-uploads. */
type Sprite = {
  actor: BacklitActor;
  id: number;
  canvas: Canvas;
  scratchRgba: Buffer;
  tControl: string;
  fPrefix: string;
  aPrefix: string;
  pPrefix: string;
  pSuffix: string;
  ticksPerPose: number;
  phaseOffset: number;
  frames: Map<number, number>;
  cachedFull: Map<number, string>;
  cachedDelta: Map<number, CachedDelta>;
  shown: number | undefined;
  lastColumn: number | undefined;
  lastOffset: number | undefined;
  lastPlacement: string;
};

/** True when Pi detected a Kitty-graphics terminal. Hush has no text fallback for the scene. */
export function hushWorkingSceneSupported(): boolean {
  return getCapabilities().images === "kitty";
}

const kitty = (controls: string): string => `\u001b_G${controls}\u001b\\`;

/**
 * One Kitty command carrying pre-compressed base64 RGBA payload, chunked as the protocol requires.
 * `continuation` opens every chunk after the first: frame data must repeat `a=f,` there.
 */
function kittyChunks(controls: string, continuation: string, base64: string): string {
  const len = base64.length;
  if (len <= KITTY_CHUNK) {
    return `\u001b_G${controls},f=32,o=z,q=2,m=0;${base64}\u001b\\`;
  }
  let sequence = "";
  for (let offset = 0; offset < len; offset += KITTY_CHUNK) {
    const more = offset + KITTY_CHUNK < len ? 1 : 0;
    const head = offset === 0 ? `${controls},f=32,o=z,q=2,m=${more}` : `${continuation}m=${more}`;
    sequence += `\u001b_G${head};${base64.slice(offset, offset + KITTY_CHUNK)}\u001b\\`;
  }
  return sequence;
}

const compressRGBA = (pixels: Buffer): string => deflateSync(pixels, { level: 1 }).toString("base64");

/** How long every actor holds one pose so backdrop + all actor frames fit FRAME_STORAGE_BUDGET together. */
function sharedTicksPerPose(backdropBytes: number, canvases: readonly Canvas[]): number {
  const perPoseBytes = canvases.reduce((sum, canvas) => sum + canvas.width * canvas.height * 4, 0);
  const budget = Math.max(perPoseBytes, FRAME_STORAGE_BUDGET - backdropBytes);
  let ticks = TICKS_PER_POSE;
  while (Math.ceil(HUSH_WORKING_SCENE_LOOP_TICKS / ticks) * perPoseBytes > budget) ticks *= 2;
  return ticks;
}

export function createHushWorkingSceneAnimation(): HushWorkingSceneAnimation {
  const backdropImageId = allocateImageId();
  const actorIds = BACKLIT_ACTORS.map(() => allocateImageId());
  const hideCommands = [backdropImageId, ...actorIds].map((id) => kitty(`a=d,d=i,i=${id},q=2`)).join("");
  const releaseCommands = [backdropImageId, ...actorIds].map((id) => kitty(`a=d,d=I,i=${id},q=2`)).join("");
  const positionsScratch: Record<BacklitActor, number> = { "wall-e": 0, eve: 0 };
  let ticks = 0;
  let background: Rgb | undefined;
  let band: Band | undefined;
  let active = false;
  let sprites: Sprite[] = [];
  let spriteSizeKey = "";

  /** Retina terminals usually report logical points, so render at 2x below 24 px cells. */
  const renderBand = (width: number, bg: Rgb): Band => {
    const cell = getCellDimensions();
    const pxPerPoint = cell.heightPx < 24 ? 2 : 1;
    const widthPx = width * cell.widthPx * pxPerPoint;
    const heightPx = HUSH_WORKING_SCENE_ROWS * cell.heightPx * pxPerPoint;
    if (band && band.width === width && band.widthPx === widthPx && band.heightPx === heightPx) return band;
    const backdrop = new Canvas(widthPx, heightPx);
    paintBacklitBackdrop(backdrop, bg);
    const rendered = renderImage(backdrop.toPNG(1).toString("base64"), { widthPx, heightPx }, {
      maxWidthCells: width,
      maxHeightCells: HUSH_WORKING_SCENE_ROWS,
      imageId: backdropImageId,
      moveCursor: false,
    });
    const lines = [rendered?.sequence ?? ""];
    for (let row = 1; row < HUSH_WORKING_SCENE_ROWS; row += 1) lines.push("");
    const nextSizeKey = `${widthPx}x${heightPx}`;
    if (nextSizeKey !== spriteSizeKey || sprites.length === 0) {
      spriteSizeKey = nextSizeKey;
      const canvases = BACKLIT_ACTORS.map((actor) => new Canvas(backlitSpriteWidth(actor, heightPx), heightPx, true));
      const poseTicks = sharedTicksPerPose(widthPx * heightPx * 4, canvases);
      sprites = BACKLIT_ACTORS.map((actor, index) => {
        const canvas = canvases[index]!;
        const id = actorIds[index]!;
        return {
          actor,
          id,
          canvas,
          scratchRgba: Buffer.allocUnsafe(canvas.width * canvas.height * 4),
          tControl: `a=t,i=${id},s=${canvas.width},v=${canvas.height}`,
          fPrefix: `a=f,i=${id},x=`,
          aPrefix: `\u001b_Ga=a,i=${id},c=`,
          pPrefix: `\u001b_Ga=p,i=${id},p=1,P=${backdropImageId},H=`,
          pSuffix: `,r=${HUSH_WORKING_SCENE_ROWS},z=${index + 1},C=1,q=2\u001b\\`,
          ticksPerPose: poseTicks,
          phaseOffset: Math.floor((index * poseTicks) / BACKLIT_ACTORS.length),
          frames: new Map(),
          cachedFull: new Map(),
          cachedDelta: new Map(),
          shown: undefined,
          lastColumn: undefined,
          lastOffset: undefined,
          lastPlacement: "",
        };
      });
    } else {
      // Width or background changed without changing sprite pixels; placements will be re-emitted.
      for (let i = 0; i < sprites.length; i += 1) {
        const sprite = sprites[i]!;
        sprite.lastColumn = undefined;
        sprite.lastOffset = undefined;
        sprite.lastPlacement = "";
      }
    }
    return { width, widthPx, heightPx, pxPerPoint, cellPx: widthPx / width, lines };
  };

  return {
    ticks: () => ticks,
    backdropId: () => backdropImageId,
    hasBackground: () => background !== undefined,
    isActive: () => active && band !== undefined,

    tick(steps = 1): string | undefined {
      const on = band;
      if (!active || !on) return undefined;
      ticks += steps > 1 ? steps : 1;
      const tick = ticks % HUSH_WORKING_SCENE_LOOP_TICKS;
      const positions = backlitActorPositions(tick / TICKS_PER_SECOND, on.widthPx, on.heightPx, positionsScratch);
      let uploads = "";
      let updates = "";
      const cellPx = on.cellPx;
      const pxPerPoint = on.pxPerPoint;

      for (let index = 0; index < sprites.length; index += 1) {
        const sprite = sprites[index]!;
        const { actor, canvas, frames, cachedFull, cachedDelta } = sprite;
        const shifted = (tick + sprite.phaseOffset) % HUSH_WORKING_SCENE_LOOP_TICKS;
        const pose = Math.floor(shifted / sprite.ticksPerPose);
        let frame = frames.get(pose);
        if (frame === undefined) {
          frame = frames.size + 1;
          frames.set(pose, frame);
          const poseTime = (pose * sprite.ticksPerPose) / TICKS_PER_SECOND;
          if (frame === 1) {
            // The image itself is the first frame, and the one a new image shows.
            let base64 = cachedFull.get(pose);
            if (base64 === undefined) {
              canvas.clear();
              paintBacklitActor(canvas, actor, poseTime, on.widthPx, on.heightPx);
              const whole = { x: 0, y: 0, width: canvas.width, height: canvas.height };
              base64 = compressRGBA(canvas.toRGBA(whole, sprite.scratchRgba));
              cachedFull.set(pose, base64);
            }
            uploads += kittyChunks(sprite.tControl, "", base64);
            sprite.shown = 1;
            sprite.lastColumn = undefined;
            sprite.lastOffset = undefined;
          } else {
            // A new frame starts transparent, so only the pixels the actor covers are sent.
            let cached = cachedDelta.get(pose);
            if (cached === undefined) {
              canvas.clear();
              paintBacklitActor(canvas, actor, poseTime, on.widthPx, on.heightPx);
              const rect = canvas.coveredRect() ?? { x: 0, y: 0, width: 1, height: 1 };
              cached = { rect, base64: compressRGBA(canvas.toRGBA(rect, sprite.scratchRgba)) };
              cachedDelta.set(pose, cached);
            }
            const { rect, base64 } = cached;
            uploads += kittyChunks(
              `${sprite.fPrefix}${rect.x},y=${rect.y},s=${rect.width},v=${rect.height}`,
              "a=f,",
              base64,
            );
          }
        }
        if (sprite.shown !== frame) {
          updates += `${sprite.aPrefix}${frame},q=2\u001b\\`;
          sprite.shown = frame;
        }
        // Where the sprite's left edge stands, as whole cells from the backdrop's and pixels into the next.
        const left = Math.round(positions[actor] - canvas.width * 0.5);
        const column = Math.floor(left / cellPx);
        const offset = Math.floor((left - column * cellPx) / pxPerPoint);
        if (column !== sprite.lastColumn || offset !== sprite.lastOffset) {
          const placement = `${sprite.pPrefix}${column},X=${offset}${sprite.pSuffix}`;
          sprite.lastColumn = column;
          sprite.lastOffset = offset;
          sprite.lastPlacement = placement;
          updates += placement;
        }
      }
      if (!uploads && !updates) return undefined;
      return updates ? `${uploads}${SYNC_BEGIN}${updates}${SYNC_END}` : uploads;
    },

    placements(): string {
      if (!active || !band) return "";
      let out = "";
      for (let i = 0; i < sprites.length; i += 1) {
        const sprite = sprites[i]!;
        if (sprite.shown !== undefined && sprite.lastPlacement) out += sprite.lastPlacement;
      }
      return out;
    },

    forgetPlacements(): void {
      for (let i = 0; i < sprites.length; i += 1) {
        const sprite = sprites[i]!;
        sprite.lastColumn = undefined;
        sprite.lastOffset = undefined;
      }
    },

    setBackground(reported: Rgb | undefined): boolean {
      const next = reported ?? background ?? FALLBACK_BACKGROUND;
      if (background && background[0] === next[0] && background[1] === next[1] && background[2] === next[2]) return false;
      background = next;
      // The rendered backdrop carries the old background; actors are transparent and keep their caches.
      band = undefined;
      return true;
    },

    forgetActors(): void {
      for (let i = 0; i < sprites.length; i += 1) {
        const sprite = sprites[i]!;
        sprite.frames.clear();
        sprite.shown = undefined;
        sprite.lastColumn = undefined;
        sprite.lastOffset = undefined;
        sprite.lastPlacement = "";
      }
    },

    hide(): string {
      active = false;
      for (let i = 0; i < sprites.length; i += 1) {
        const sprite = sprites[i]!;
        sprite.lastColumn = undefined;
        sprite.lastOffset = undefined;
      }
      return hideCommands;
    },

    release(): string {
      active = false;
      band = undefined;
      for (let i = 0; i < sprites.length; i += 1) {
        const sprite = sprites[i]!;
        sprite.frames.clear();
        sprite.shown = undefined;
        sprite.lastColumn = undefined;
        sprite.lastOffset = undefined;
        sprite.lastPlacement = "";
      }
      return releaseCommands;
    },

    reset(): void {
      ticks = 0;
    },

    render(width: number): string[] {
      if (width < 2 || !hushWorkingSceneSupported()) return [];
      // Hold the band's place until the terminal reports its background.
      if (!background) return Array.from({ length: HUSH_WORKING_SCENE_ROWS }, () => "");
      active = true;
      band = renderBand(width, background);
      return band.lines;
    },
  };
}

type FullscreenUploadState = {
  uploadedKittyImages?: Map<number, unknown>;
};

/**
 * Build the temporary Hush working widget bound to one caller-owned animation.
 * Pi disposes the previous component before installing a replacement under the same
 * key and when it clears extension widgets, so the scheduler cannot outlive the widget
 * or duplicate. Ticks never request a Pi render: they write their commands directly,
 * and the band lines stay unchanged until a resize or a new terminal background.
 */
export function createHushWorkingSceneWidget(
  tui: TUI,
  animation: HushWorkingSceneAnimation = createHushWorkingSceneAnimation(),
): Component & { dispose(): void } {
  let disposed = false;
  let fullRedraws = tui.fullRedraws;
  const viewport = isViewportTUI(tui);
  const backdropId = animation.backdropId();
  const backdropIdRe = new RegExp(`(?:^|,)i=${backdropId}(?:[,;\u001b])`);

  if (viewport) {
    // If Pi cleared or evicted the backdrop while hidden (e.g. suspend/external editor),
    // Rex may also have lost the actor images: re-send them from the compressed cache.
    const uploaded = (tui as unknown as FullscreenUploadState).uploadedKittyImages;
    if (uploaded !== undefined && !uploaded.has(backdropId)) {
      animation.forgetActors();
    }
  }

  // Intercept Pi's terminal writes while mounted so that whenever TuiAltScreen clears
  // all Kitty placements (`a=d,d=a`) and re-places the backdrop, the actors are restored
  // inside the exact same synchronized-output frame (zero blank-backdrop blink).
  const terminal = tui.terminal;
  const rawWrite = terminal.write;
  const interceptedWrite = (data: string): void => {
    if (!disposed) {
      if (data.includes(DELETE_ALL_IMAGES) || data.includes(ERASE_DISPLAY)) {
        animation.forgetActors();
      } else if (data.includes(DELETE_ALL_PLACEMENTS)) {
        if (backdropIdRe.test(data) && data.endsWith(SYNC_END)) {
          const restore = animation.placements();
          if (restore) {
            rawWrite.call(terminal, `${data.slice(0, -SYNC_END.length)}${restore}${SYNC_END}`);
            return;
          }
        }
        animation.forgetPlacements();
      }
    }
    rawWrite.call(terminal, data);
  };
  terminal.write = interceptedWrite;

  let timer: NodeJS.Timeout | undefined;
  let clockOrigin = performance.now();
  let emittedSteps = 0;

  const scheduleTick = (): void => {
    if (disposed) return;
    const targetAt = clockOrigin + (emittedSteps + 1) * FRAME_INTERVAL_MS;
    const delay = Math.max(1, Math.floor(targetAt - performance.now()));
    timer = setTimeout(() => {
      timer = undefined;
      if (disposed) return;
      const now = performance.now();
      if (tui.fullRedraws !== fullRedraws) {
        fullRedraws = tui.fullRedraws;
        if (!viewport) {
          animation.forgetActors();
        } else {
          // Pi fullscreen skips CSI 2 J when Kitty images are uploaded; only re-send
          // actors if Pi's uploaded set was cleared (e.g. suspend/editor or eviction).
          const uploaded = (tui as unknown as FullscreenUploadState).uploadedKittyImages;
          if (uploaded === undefined || !uploaded.has(backdropId)) {
            animation.forgetActors();
          }
        }
      }
      if (!animation.isActive()) {
        clockOrigin = now;
        emittedSteps = 0;
        scheduleTick();
        return;
      }
      const targetSteps = Math.floor((now - clockOrigin) / FRAME_INTERVAL_MS);
      let steps = targetSteps - emittedSteps;
      if (steps <= 0) {
        steps = 1;
        emittedSteps += 1;
      } else if (steps > MAX_CATCHUP_TICKS) {
        // Long stall (e.g. laptop sleep / suspend): re-anchor smoothly instead of jumping far ahead.
        clockOrigin = now;
        emittedSteps = 0;
        steps = 1;
      } else {
        emittedSteps = targetSteps;
      }
      const commands = animation.tick(steps);
      if (commands) rawWrite.call(terminal, commands);
      scheduleTick();
    }, delay);
    // The animation must never keep Pi's process alive on its own.
    timer.unref();
  };
  scheduleTick();

  const applyColors = ({ background }: TerminalColors): void => {
    if (disposed) return;
    if (animation.setBackground(background && [background.r, background.g, background.b])) tui.requestRender();
  };
  const queryColors = (): void => {
    void tui.queryTerminalColors({ timeoutMs: BACKGROUND_QUERY_MS, onLateReply: applyColors }).then(applyColors);
  };
  // Query once until known; re-query only when the terminal announces a colour scheme change.
  if (!animation.hasBackground()) queryColors();
  const unsubscribeColorScheme = tui.onTerminalColorSchemeChange(() => {
    if (!disposed) queryColors();
  });

  return {
    render: (width) => (disposed ? [] : animation.render(width)),
    // The lines depend only on size and the terminal background, never on Pi's theme.
    invalidate: () => {},
    dispose: () => {
      if (disposed) return;
      disposed = true;
      if (timer !== undefined) clearTimeout(timer);
      timer = undefined;
      unsubscribeColorScheme?.();
      if (terminal.write === interceptedWrite) terminal.write = rawWrite;
      rawWrite.call(terminal, viewport ? animation.hide() : animation.release());
    },
  };
}
