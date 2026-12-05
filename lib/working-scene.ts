// dev-hush - animated working presentation.
//
// Widget lifecycle adapted from the Firstmate project's Calm implementation.
// Copyright (c) 2026 Kun Chen. MIT License - see the LICENSE file in this directory.
//
// Hush replaces Pi's stock working row with a four-row Kitty-graphics scene (see
// ./scene/backlit.ts) while one logical agent run is active. This module owns the
// deterministic tick clock, the session-scoped freeze/resume state, the band lines Pi
// renders, the commands that animate the band, and the temporary TUI widget. ../index.ts
// owns when the presentation is installed and removed, and stays the sole caller of
// setWorkingVisible().
//
// Transport: the terminal holds the scene as layers (see dev's ADR 0008):
// - The backdrop is one opaque image placed through Pi's renderImage() so Pi registers its
//   metadata, reuses placements (`a=p`) on row shifts and overlays, and keeps uploaded
//   images alive across fullscreen redraws by using `a=d,d=a` instead of erasing the
//   display with `CSI 2 J`.
// - Each actor is a small transparent image whose frames are its poses, twelve per second
//   of the loop, staggered across ticks so two actors never rasterize on the same tick.
//   A pose is painted, compressed, and cached the first time it is shown; after one loop
//   nothing is painted or uploaded again.
// - Every tick names each actor's frame when its pose changes (`a=a`) and puts the actor
//   at its x relative to the backdrop (`a=p` with `P`, `H`, `X`), wrapped in synchronized
//   output (`CSI ? 2026 h/l`) and written straight to the terminal.
//
// Storage and lifecycle:
// - Rex enforces a 128 MiB per-terminal Kitty storage limit across all images, evicting
//   other images when exceeded. Backdrop plus all actor frames share one 96 MiB budget so
//   the scene never evicts its own backdrop or other images.
// - In fullscreen mode (`isViewportTUI`), hiding the widget between turns deletes only
//   placements (`a=d,d=i`) and keeps image data and frames hot in Rex so the next turn
//   resumes immediately with zero pixel uploads. If Pi ever clears its uploaded-image set
//   (e.g. after suspend/external editor or offscreen eviction), actors re-upload from the
//   in-memory compressed cache with zero raster or zlib cost. On main-screen TUIs, hiding
//   and full redraws free image data (`d=I`) and likewise re-upload from the compressed cache.
//
// Background: the backdrop is painted over the terminal's own background so the band has
// no visible edge. The first widget queries the terminal once through Pi's
// TUI.queryTerminalColors() and keeps the answer across working periods; theme switches
// re-query through TUI.onTerminalColorSchemeChange().
//
// Verified against Pi 1.7.0 and Rex 0.1.0-preview.37 (server 0.1.0-preview.25):
// ExtensionUIContext.setWidget() with a component factory, per-widget dispose(),
// TUI.terminal.write(), TUI.fullRedraws, isViewportTUI(), TUI.queryTerminalColors(),
// TUI.onTerminalColorSchemeChange(), renderImage(), and in Rex relative placements,
// frames added to a placement-free image, placement-only deletion (`d=i`), and the
// 128 MiB per-terminal storage limit.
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
   * Advance one scheduler tick and return the Kitty commands that show it: poses not sent
   * yet, the frame each actor shows and where each stands. Undefined while no band is
   * active, and time then stands still.
   */
  tick(): string | undefined;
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
type Band = { width: number; widthPx: number; heightPx: number; pxPerPoint: number; lines: string[] };
type CachedDelta = { rect: Rect; base64: string };
/** One actor's image: `frames` maps poses held by the terminal to frame numbers; compressed caches survive re-uploads. */
type Sprite = {
  actor: BacklitActor;
  id: number;
  canvas: Canvas;
  ticksPerPose: number;
  phaseOffset: number;
  frames: Map<number, number>;
  cachedFull: Map<number, string>;
  cachedDelta: Map<number, CachedDelta>;
  shown: number | undefined;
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
  let sequence = "";
  for (let offset = 0; offset < base64.length; offset += KITTY_CHUNK) {
    const more = offset + KITTY_CHUNK < base64.length ? 1 : 0;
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
      sprites = BACKLIT_ACTORS.map((actor, index) => ({
        actor,
        id: actorIds[index]!,
        canvas: canvases[index]!,
        ticksPerPose: poseTicks,
        phaseOffset: Math.floor((index * poseTicks) / BACKLIT_ACTORS.length),
        frames: new Map(),
        cachedFull: new Map(),
        cachedDelta: new Map(),
        shown: undefined,
      }));
    }
    return { width, widthPx, heightPx, pxPerPoint, lines };
  };

  /** The commands that make `sprite` show the loop's `tick` on `on`. */
  const show = (sprite: Sprite, tick: number, on: Band, layer: number, x: number): string => {
    const { actor, id, canvas, frames, cachedFull, cachedDelta } = sprite;
    const shifted = (tick + sprite.phaseOffset) % HUSH_WORKING_SCENE_LOOP_TICKS;
    const pose = Math.floor(shifted / sprite.ticksPerPose);
    let commands = "";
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
          base64 = compressRGBA(canvas.toRGBA(whole));
          cachedFull.set(pose, base64);
        }
        commands += kittyChunks(`a=t,i=${id},s=${canvas.width},v=${canvas.height}`, "", base64);
        sprite.shown = 1;
      } else {
        // A new frame starts transparent, so only the pixels the actor covers are sent.
        let cached = cachedDelta.get(pose);
        if (cached === undefined) {
          canvas.clear();
          paintBacklitActor(canvas, actor, poseTime, on.widthPx, on.heightPx);
          const rect = canvas.coveredRect() ?? { x: 0, y: 0, width: 1, height: 1 };
          cached = { rect, base64: compressRGBA(canvas.toRGBA(rect)) };
          cachedDelta.set(pose, cached);
        }
        const { rect, base64 } = cached;
        commands += kittyChunks(
          `a=f,i=${id},x=${rect.x},y=${rect.y},s=${rect.width},v=${rect.height}`,
          "a=f,",
          base64,
        );
      }
    }
    if (sprite.shown !== frame) {
      commands += kitty(`a=a,i=${id},c=${frame},q=2`);
      sprite.shown = frame;
    }
    // Where the sprite's left edge stands, as whole cells from the backdrop's and pixels into the next.
    const left = Math.round(x - canvas.width / 2);
    const cellPx = on.widthPx / on.width;
    const column = Math.floor(left / cellPx);
    const offset = Math.floor((left - column * cellPx) / on.pxPerPoint);
    return `${commands}${kitty(`a=p,i=${id},p=1,P=${backdropImageId},H=${column},X=${offset},r=${HUSH_WORKING_SCENE_ROWS},z=${layer},C=1,q=2`)}`;
  };

  return {
    ticks: () => ticks,
    backdropId: () => backdropImageId,
    hasBackground: () => background !== undefined,

    tick(): string | undefined {
      const on = band;
      if (!active || !on) return undefined;
      ticks += 1;
      const tick = ticks % HUSH_WORKING_SCENE_LOOP_TICKS;
      const positions = backlitActorPositions(tick / TICKS_PER_SECOND, on.widthPx, on.heightPx);
      let commands = "";
      for (let index = 0; index < sprites.length; index += 1) {
        const sprite = sprites[index]!;
        commands += show(sprite, tick, on, index + 1, positions[sprite.actor]);
      }
      return commands ? `${SYNC_BEGIN}${commands}${SYNC_END}` : undefined;
    },

    setBackground(reported: Rgb | undefined): boolean {
      const next = reported ?? background ?? FALLBACK_BACKGROUND;
      if (background && background.every((v, i) => v === next[i])) return false;
      background = next;
      // The rendered backdrop carries the old background; actors are transparent and keep their caches.
      band = undefined;
      return true;
    },

    forgetActors(): void {
      for (const sprite of sprites) {
        sprite.frames.clear();
        sprite.shown = undefined;
      }
    },

    hide(): string {
      active = false;
      return [backdropImageId, ...actorIds].map((id) => kitty(`a=d,d=i,i=${id},q=2`)).join("");
    },

    release(): string {
      active = false;
      band = undefined;
      for (const sprite of sprites) {
        sprite.frames.clear();
        sprite.shown = undefined;
      }
      return [backdropImageId, ...actorIds].map((id) => kitty(`a=d,d=I,i=${id},q=2`)).join("");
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
  if (viewport) {
    // If Pi cleared or evicted the backdrop while hidden (e.g. suspend/external editor),
    // Rex may also have lost the actor images: re-send them from the compressed cache.
    const uploaded = (tui as unknown as FullscreenUploadState).uploadedKittyImages;
    if (uploaded !== undefined && !uploaded.has(animation.backdropId())) {
      animation.forgetActors();
    }
  }
  let timer: NodeJS.Timeout | undefined;
  let nextAt = performance.now() + FRAME_INTERVAL_MS;

  const scheduleTick = (): void => {
    if (disposed) return;
    const delay = Math.max(1, Math.round(nextAt - performance.now()));
    timer = setTimeout(() => {
      timer = undefined;
      if (disposed) return;
      const now = performance.now();
      nextAt = Math.max(now, nextAt) + FRAME_INTERVAL_MS;
      if (tui.fullRedraws !== fullRedraws) {
        fullRedraws = tui.fullRedraws;
        if (!viewport) {
          animation.forgetActors();
        } else {
          // Pi 1.6+ fullscreen skips CSI 2 J when Kitty images are uploaded; only re-send
          // actors if Pi's uploaded set was cleared (e.g. suspend/editor or eviction).
          const uploaded = (tui as unknown as FullscreenUploadState).uploadedKittyImages;
          if (uploaded === undefined || !uploaded.has(animation.backdropId())) {
            animation.forgetActors();
          }
        }
      }
      const commands = animation.tick();
      if (commands) tui.terminal.write(commands);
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
      tui.terminal.write(viewport ? animation.hide() : animation.release());
    },
  };
}
