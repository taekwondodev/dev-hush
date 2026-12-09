// dev-hush - raster painter for the working scene.
//
// An RGB canvas, opaque or with coverage, an affine painter that fills signed distance
// fields with analytic anti-aliasing, and the two encodings the Kitty graphics protocol
// takes from it: PNG and raw RGBA. Node built-ins only (zlib), so the extension adds no
// dependency.
import { crc32, deflateSync } from "node:zlib";

export type Rgb = readonly [number, number, number];
export type Point = readonly [number, number];
export type FillOptions = {
  /** Coverage multiplier, 0..1. */
  alpha?: number;
  /** Glow falloff distance in local units; 0 means a hard anti-aliased edge. */
  soft?: number;
  /** Accent inks keep their colour while a silhouette style is active. */
  accent?: boolean;
};
type Matrix = [number, number, number, number, number, number];
type Sdf = (x: number, y: number) => number;

export const clamp = (v: number, lo: number, hi: number): number => (v < lo ? lo : v > hi ? hi : v);
export const lerp = (a: number, b: number, t: number): number => a + (b - a) * t;
export const mix = (c1: Rgb, c2: Rgb, t: number): Rgb => [lerp(c1[0], c2[0], t), lerp(c1[1], c2[1], t), lerp(c1[2], c2[2], t)];
/** Deterministic hash in [0, 1). */
export const hash = (n: number): number => {
  const s = Math.sin(n * 127.1 + 311.7) * 43758.5453;
  return s - Math.floor(s);
};

/** A pixel rectangle inside a canvas. */
export type Rect = { x: number; y: number; width: number; height: number };

const INV_ALPHA = new Float64Array(256);
for (let a = 1; a < 256; a += 1) INV_ALPHA[a] = 255 / a;

const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const PNG_IEND = Buffer.from([0, 0, 0, 0, 73, 69, 78, 68, 174, 66, 96, 130]);

function writePngChunk(out: Buffer, offset: number, type0: number, type1: number, type2: number, type3: number, body: Buffer): number {
  const len = body.length;
  out.writeUInt32BE(len, offset);
  out[offset + 4] = type0;
  out[offset + 5] = type1;
  out[offset + 6] = type2;
  out[offset + 7] = type3;
  body.copy(out, offset + 8);
  const crc = crc32(out.subarray(offset + 4, offset + 8 + len)) >>> 0;
  out.writeUInt32BE(crc, offset + 8 + len);
  return offset + 12 + len;
}

export class Canvas {
  readonly width: number;
  readonly height: number;
  readonly data: Uint8ClampedArray;
  /**
   * Coverage per pixel, 0..255, on a transparent canvas; null on an opaque one. A transparent
   * canvas starts empty and holds `data` premultiplied, so painting on it and laying the
   * result over a backdrop equals painting on the backdrop.
   */
  readonly alpha: Uint8ClampedArray | null;

  constructor(width: number, height: number, transparent = false) {
    this.width = width;
    this.height = height;
    this.data = new Uint8ClampedArray(width * height * 3);
    this.alpha = transparent ? new Uint8ClampedArray(width * height) : null;
  }

  /** Empty a transparent canvas. */
  clear(): void {
    this.data.fill(0);
    this.alpha?.fill(0);
  }

  /** The smallest rectangle holding every covered pixel of a transparent canvas, if any. */
  coveredRect(): Rect | undefined {
    const { width, height, alpha } = this;
    if (!alpha) return { x: 0, y: 0, width, height };
    let left = width;
    let right = -1;
    let top = height;
    let bottom = -1;
    for (let y = 0; y < height; y += 1) {
      const row = y * width;
      let first = 0;
      while (first < width && alpha[row + first] === 0) first += 1;
      if (first === width) continue;
      let last = width - 1;
      while (alpha[row + last] === 0) last -= 1;
      if (first < left) left = first;
      if (last > right) right = last;
      if (top === height) top = y;
      bottom = y;
    }
    return right < 0 ? undefined : { x: left, y: top, width: right - left + 1, height: bottom - top + 1 };
  }

  /** `rect` as RGBA bytes with straight alpha, the Kitty protocol's f=32. */
  toRGBA({ x, y, width, height }: Rect, target?: Buffer): Buffer {
    const { data, alpha } = this;
    const byteLength = width * height * 4;
    const out = target && target.length >= byteLength ? target.subarray(0, byteLength) : Buffer.allocUnsafe(byteLength);
    const canvasWidth = this.width;
    if (!alpha) {
      for (let row = 0; row < height; row += 1) {
        let from = ((y + row) * canvasWidth + x) * 3;
        let to = row * width * 4;
        for (let column = 0; column < width; column += 1, from += 3, to += 4) {
          out[to] = data[from]!;
          out[to + 1] = data[from + 1]!;
          out[to + 2] = data[from + 2]!;
          out[to + 3] = 255;
        }
      }
      return out;
    }
    for (let row = 0; row < height; row += 1) {
      let from = (y + row) * canvasWidth + x;
      let to = row * width * 4;
      for (let column = 0; column < width; column += 1, from += 1, to += 4) {
        const a = alpha[from]!;
        if (a === 0) {
          out[to] = 0;
          out[to + 1] = 0;
          out[to + 2] = 0;
          out[to + 3] = 0;
          continue;
        }
        const f3 = from * 3;
        if (a === 255) {
          out[to] = data[f3]!;
          out[to + 1] = data[f3 + 1]!;
          out[to + 2] = data[f3 + 2]!;
          out[to + 3] = 255;
        } else {
          const scale = INV_ALPHA[a]!;
          const r = (data[f3]! * scale + 0.5) | 0;
          const g = (data[f3 + 1]! * scale + 0.5) | 0;
          const b = (data[f3 + 2]! * scale + 0.5) | 0;
          out[to] = r > 255 ? 255 : r;
          out[to + 1] = g > 255 ? 255 : g;
          out[to + 2] = b > 255 ? 255 : b;
          out[to + 3] = a;
        }
      }
    }
    return out;
  }

  /** Fill rows [y0, y1) with a solid opaque RGB colour. */
  fillSolid(y0: number, y1: number, color: Rgb): void {
    const top = clamp(Math.floor(y0), 0, this.height);
    const bottom = clamp(Math.ceil(y1), 0, this.height);
    if (top >= bottom) return;
    const [r, g, b] = color;
    const stride = this.width * 3;
    let o = top * stride;
    for (let x = 0; x < this.width; x += 1, o += 3) {
      this.data[o] = r;
      this.data[o + 1] = g;
      this.data[o + 2] = b;
    }
    const firstRow = this.data.subarray(top * stride, (top + 1) * stride);
    for (let y = top + 1; y < bottom; y += 1) {
      this.data.set(firstRow, y * stride);
    }
  }

  /** Opaque vertical gradient over rows [y0, y1). Stops are [position 0..1, rgb]. */
  vgrad(y0: number, y1: number, stops: ReadonlyArray<readonly [number, Rgb]>): void {
    const top = clamp(Math.floor(y0), 0, this.height);
    const bottom = clamp(Math.ceil(y1), 0, this.height);
    for (let y = top; y < bottom; y += 1) {
      const t = (y - y0) / Math.max(1, y1 - y0);
      let i = 0;
      while (i < stops.length - 2 && t > stops[i + 1]![0]) i += 1;
      const [p0, c0] = stops[i]!;
      const [p1, c1] = stops[i + 1]!;
      const [r, g, b] = mix(c0, c1, clamp((t - p0) / (p1 - p0 || 1), 0, 1));
      let o = y * this.width * 3;
      for (let x = 0; x < this.width; x += 1, o += 3) {
        this.data[o] = r;
        this.data[o + 1] = g;
        this.data[o + 2] = b;
      }
    }
  }

  toPNG(level = 1): Buffer {
    const { width: w, height: h, data } = this;
    const stride = w * 3;
    const raw = Buffer.allocUnsafe((stride + 1) * h);
    for (let y = 0; y < h; y += 1) {
      const row = y * stride;
      const out = y * (stride + 1);
      raw[out] = 1; // Sub filter: gradients compress far better than unfiltered rows.
      raw[out + 1] = data[row]!;
      raw[out + 2] = data[row + 1]!;
      raw[out + 3] = data[row + 2]!;
      for (let i = 3; i < stride; i += 1) {
        raw[out + 1 + i] = (data[row + i]! - data[row + i - 3]!) & 255;
      }
    }
    const ihdr = Buffer.allocUnsafe(13);
    ihdr.writeUInt32BE(w, 0);
    ihdr.writeUInt32BE(h, 4);
    ihdr[8] = 8;
    ihdr[9] = 2; // 8-bit RGB
    ihdr[10] = 0;
    ihdr[11] = 0;
    ihdr[12] = 0;
    const idat = deflateSync(raw, { level });
    const png = Buffer.allocUnsafe(PNG_SIGNATURE.length + (12 + 13) + (12 + idat.length) + PNG_IEND.length);
    PNG_SIGNATURE.copy(png, 0);
    let offset = PNG_SIGNATURE.length;
    offset = writePngChunk(png, offset, 73, 72, 68, 82, ihdr); // IHDR
    offset = writePngChunk(png, offset, 73, 68, 65, 84, idat); // IDAT
    PNG_IEND.copy(png, offset);
    return png;
  }
}

// Signed distance functions in local units (negative inside).
export const sdCircle = (x: number, y: number, cx: number, cy: number, r: number): number => {
  const dx = x - cx;
  const dy = y - cy;
  return Math.sqrt(dx * dx + dy * dy) - r;
};
export const sdEllipse = (x: number, y: number, rx: number, ry: number): number => {
  const x0 = x / rx;
  const y0 = y / ry;
  const k0 = Math.sqrt(x0 * x0 + y0 * y0);
  const x1 = x0 / rx;
  const y1 = y0 / ry;
  const k1 = Math.sqrt(x1 * x1 + y1 * y1);
  return k1 === 0 ? -Math.min(rx, ry) : (k0 * (k0 - 1)) / k1;
};

/**
 * Painter styles. `silhouette` replaces every non-accent ink, which is how the backlit
 * characters are drawn; `flat` replaces every ink, accents included, which is how their
 * rim light is drawn; `opacity` scales every fill.
 */
type Style = { silhouette: Rgb | null; flat: Rgb | null; opacity: number };

const DEFAULT_FILL: FillOptions = {};
const POLY_SCRATCH_CAP = 8;
const polyVx = new Float64Array(POLY_SCRATCH_CAP);
const polyVy = new Float64Array(POLY_SCRATCH_CAP);
const polyVjY = new Float64Array(POLY_SCRATCH_CAP);
const polyEx = new Float64Array(POLY_SCRATCH_CAP);
const polyEy = new Float64Array(POLY_SCRATCH_CAP);
const polyInvLenSq = new Float64Array(POLY_SCRATCH_CAP);

/** Compute integer pixel bounds [px0, px1, py0, py1] of local box under matrix [a,b,c,d,e,f]. */
function boundsOf(
  a: number,
  b: number,
  c: number,
  d: number,
  e: number,
  f: number,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  pad: number,
  width: number,
  height: number,
): [number, number, number, number] {
  const p0x = a * x0 + c * y0 + e;
  const p1x = a * x1 + c * y0 + e;
  const p2x = a * x0 + c * y1 + e;
  const p3x = a * x1 + c * y1 + e;
  let minX = p0x;
  let maxX = p0x;
  if (p1x < minX) minX = p1x;
  if (p1x > maxX) maxX = p1x;
  if (p2x < minX) minX = p2x;
  if (p2x > maxX) maxX = p2x;
  if (p3x < minX) minX = p3x;
  if (p3x > maxX) maxX = p3x;

  const p0y = b * x0 + d * y0 + f;
  const p1y = b * x1 + d * y0 + f;
  const p2y = b * x0 + d * y1 + f;
  const p3y = b * x1 + d * y1 + f;
  let minY = p0y;
  let maxY = p0y;
  if (p1y < minY) minY = p1y;
  if (p1y > maxY) maxY = p1y;
  if (p2y < minY) minY = p2y;
  if (p2y > maxY) maxY = p2y;
  if (p3y < minY) minY = p3y;
  if (p3y > maxY) maxY = p3y;

  const px0 = clamp(Math.floor(minX - pad), 0, width);
  const px1 = clamp(Math.ceil(maxX + pad), 0, width);
  const py0 = clamp(Math.floor(minY - pad), 0, height);
  const py1 = clamp(Math.ceil(maxY + pad), 0, height);
  return [px0, px1, py0, py1];
}

/** Affine painter over a Canvas. */
export class Painter {
  readonly c: Canvas;
  style: Style = { silhouette: null, flat: null, opacity: 1 };
  private m: Matrix = [1, 0, 0, 1, 0, 0];
  private readonly stack: Array<{ m: Matrix; style: Style }> = [];

  constructor(canvas: Canvas) {
    this.c = canvas;
  }

  save(): void {
    const m = this.m;
    const s = this.style;
    this.stack.push({
      m: [m[0], m[1], m[2], m[3], m[4], m[5]],
      style: { silhouette: s.silhouette, flat: s.flat, opacity: s.opacity },
    });
  }

  restore(): void {
    const saved = this.stack.pop();
    if (!saved) return;
    this.m = saved.m;
    this.style = saved.style;
  }

  translate(x: number, y: number): void {
    const m = this.m;
    m[4] = m[0] * x + m[2] * y + m[4];
    m[5] = m[1] * x + m[3] * y + m[5];
  }

  scale(sx: number, sy = sx): void {
    const m = this.m;
    m[0] *= sx;
    m[1] *= sx;
    m[2] *= sy;
    m[3] *= sy;
  }

  rotate(r: number): void {
    const cs = Math.cos(r);
    const sn = Math.sin(r);
    const m = this.m;
    const a = m[0];
    const b = m[1];
    const c = m[2];
    const d = m[3];
    m[0] = a * cs + c * sn;
    m[1] = b * cs + d * sn;
    m[2] = c * cs - a * sn;
    m[3] = d * cs - b * sn;
  }

  private ink(color: Rgb, accent: boolean): Rgb {
    if (this.style.flat) return this.style.flat;
    return this.style.silhouette && !accent ? this.style.silhouette : color;
  }

  /** Fill `sdf` over the local box [x0, y0, x1, y1]. */
  fill(sdf: Sdf, x0: number, y0: number, x1: number, y1: number, color: Rgb, o: FillOptions = DEFAULT_FILL): void {
    const [a, b, c, d, e, f] = this.m;
    const det = a * d - b * c;
    if (!det) return;
    const alpha = o.alpha ?? 1;
    const soft = o.soft ?? 0;
    const accent = o.accent ?? false;
    const scale = Math.sqrt(Math.abs(det));
    const softPx = soft * scale;
    const pad = softPx + 1.5;
    const { width, height, data, alpha: coverage } = this.c;
    const [px0, px1, py0, py1] = boundsOf(a, b, c, d, e, f, x0, y0, x1, y1, pad, width, height);
    if (px0 >= px1 || py0 >= py1) return;
    const [r, g, bl] = this.ink(color, accent);
    const base = alpha * this.style.opacity;
    const invDet = 1 / det;
    const aInv = a * invDet;
    const bInv = b * invDet;
    const cInv = c * invDet;
    const dInv = d * invDet;
    const invSoftPx = softPx > 0 ? 1 / softPx : 0;
    for (let py = py0; py < py1; py += 1) {
      const Y = py + 0.5 - f;
      const lxBase = -cInv * Y;
      const lyBase = aInv * Y;
      let idx = py * width + px0;
      let off = idx * 3;
      for (let px = px0; px < px1; px += 1, idx += 1, off += 3) {
        const X = px + 0.5 - e;
        const dist = sdf(dInv * X + lxBase, lyBase - bInv * X) * scale;
        let cover: number;
        if (softPx > 0) {
          cover = dist <= 0 ? 1 : 1 - dist * invSoftPx;
          if (cover <= 0) continue;
          cover *= cover;
        } else {
          cover = 0.5 - dist;
          if (cover <= 0) continue;
          if (cover > 1) cover = 1;
        }
        const k = cover * base;
        data[off] = data[off]! + (r - data[off]!) * k;
        data[off + 1] = data[off + 1]! + (g - data[off + 1]!) * k;
        data[off + 2] = data[off + 2]! + (bl - data[off + 2]!) * k;
        if (coverage) coverage[idx] = coverage[idx]! + (255 - coverage[idx]!) * k;
      }
    }
  }

  circle(cx: number, cy: number, radius: number, color: Rgb, o: FillOptions = DEFAULT_FILL): void {
    const [a, b, c, d, e, f] = this.m;
    const det = a * d - b * c;
    if (!det) return;
    const alpha = o.alpha ?? 1;
    const soft = o.soft ?? 0;
    const accent = o.accent ?? false;
    const scale = Math.sqrt(Math.abs(det));
    const softPx = soft * scale;
    const pad = softPx + 1.5;
    const { width, height, data, alpha: coverage } = this.c;
    const [px0, px1, py0, py1] = boundsOf(a, b, c, d, e, f, cx - radius, cy - radius, cx + radius, cy + radius, pad, width, height);
    if (px0 >= px1 || py0 >= py1) return;
    const [r, g, bl] = this.ink(color, accent);
    const base = alpha * this.style.opacity;
    const invDet = 1 / det;
    const aInv = a * invDet;
    const bInv = b * invDet;
    const cInv = c * invDet;
    const dInv = d * invDet;
    const maxLocal = radius + (softPx > 0 ? soft : 0.5 / scale);
    const maxLocalSq = maxLocal * maxLocal;
    const invSoftPx = softPx > 0 ? 1 / softPx : 0;

    if (b === 0 && c === 0) {
      const xStart = px0 + 0.5 - e;
      for (let py = py0; py < py1; py += 1) {
        const dy = aInv * (py + 0.5 - f) - cy;
        const dySq = dy * dy;
        if (dySq >= maxLocalSq) continue;
        let dx = dInv * xStart - cx;
        let idx = py * width + px0;
        let off = idx * 3;
        for (let px = px0; px < px1; px += 1, dx += dInv, idx += 1, off += 3) {
          const dSq = dx * dx + dySq;
          if (dSq >= maxLocalSq) continue;
          const dist = (Math.sqrt(dSq) - radius) * scale;
          let cover: number;
          if (softPx > 0) {
            cover = dist <= 0 ? 1 : 1 - dist * invSoftPx;
            if (cover <= 0) continue;
            cover *= cover;
          } else {
            cover = 0.5 - dist;
            if (cover <= 0) continue;
            if (cover > 1) cover = 1;
          }
          const k = cover * base;
          data[off] = data[off]! + (r - data[off]!) * k;
          data[off + 1] = data[off + 1]! + (g - data[off + 1]!) * k;
          data[off + 2] = data[off + 2]! + (bl - data[off + 2]!) * k;
          if (coverage) coverage[idx] = coverage[idx]! + (255 - coverage[idx]!) * k;
        }
      }
      return;
    }

    for (let py = py0; py < py1; py += 1) {
      const Y = py + 0.5 - f;
      const lxBase = -cInv * Y - cx;
      const lyBase = aInv * Y - cy;
      let idx = py * width + px0;
      let off = idx * 3;
      for (let px = px0; px < px1; px += 1, idx += 1, off += 3) {
        const X = px + 0.5 - e;
        const dx = dInv * X + lxBase;
        const dy = lyBase - bInv * X;
        const dSq = dx * dx + dy * dy;
        if (dSq >= maxLocalSq) continue;
        const dist = (Math.sqrt(dSq) - radius) * scale;
        let cover: number;
        if (softPx > 0) {
          cover = dist <= 0 ? 1 : 1 - dist * invSoftPx;
          if (cover <= 0) continue;
          cover *= cover;
        } else {
          cover = 0.5 - dist;
          if (cover <= 0) continue;
          if (cover > 1) cover = 1;
        }
        const k = cover * base;
        data[off] = data[off]! + (r - data[off]!) * k;
        data[off + 1] = data[off + 1]! + (g - data[off + 1]!) * k;
        data[off + 2] = data[off + 2]! + (bl - data[off + 2]!) * k;
        if (coverage) coverage[idx] = coverage[idx]! + (255 - coverage[idx]!) * k;
      }
    }
  }

  ellipse(cx: number, cy: number, rx: number, ry: number, color: Rgb, o: FillOptions = DEFAULT_FILL, rot = 0): void {
    const m = this.m;
    let a = m[0];
    let b = m[1];
    let c = m[2];
    let d = m[3];
    const e = a * cx + c * cy + m[4];
    const f = b * cx + d * cy + m[5];
    if (rot) {
      const cs = Math.cos(rot);
      const sn = Math.sin(rot);
      const na = a * cs + c * sn;
      const nb = b * cs + d * sn;
      const nc = c * cs - a * sn;
      const nd = d * cs - b * sn;
      a = na;
      b = nb;
      c = nc;
      d = nd;
    }
    const det = a * d - b * c;
    if (!det) return;
    const alpha = o.alpha ?? 1;
    const soft = o.soft ?? 0;
    const accent = o.accent ?? false;
    const scale = Math.sqrt(Math.abs(det));
    const softPx = soft * scale;
    const pad = softPx + 1.5;
    const { width, height, data, alpha: coverage } = this.c;
    const [px0, px1, py0, py1] = boundsOf(a, b, c, d, e, f, -rx, -ry, rx, ry, pad, width, height);
    if (px0 >= px1 || py0 >= py1) return;
    const [r, g, bl] = this.ink(color, accent);
    const base = alpha * this.style.opacity;
    const invDet = 1 / det;
    const aInv = a * invDet;
    const bInv = b * invDet;
    const cInv = c * invDet;
    const dInv = d * invDet;
    const invRx = 1 / rx;
    const invRy = 1 / ry;
    const invRx4 = invRx * invRx * invRx * invRx;
    const invRy4 = invRy * invRy * invRy * invRy;
    const minR = rx < ry ? rx : ry;
    const negMinR = -minR;
    const maxK0 = 1 + (softPx > 0 ? soft : 0.5 / scale) / minR;
    const maxK0Sq = maxK0 * maxK0;
    const invSoftPx = softPx > 0 ? 1 / softPx : 0;

    for (let py = py0; py < py1; py += 1) {
      const Y = py + 0.5 - f;
      const lxBase = -cInv * Y;
      const lyBase = aInv * Y;
      let idx = py * width + px0;
      let off = idx * 3;
      for (let px = px0; px < px1; px += 1, idx += 1, off += 3) {
        const X = px + 0.5 - e;
        const lx = dInv * X + lxBase;
        const ly = lyBase - bInv * X;
        const x0 = lx * invRx;
        const y0 = ly * invRy;
        const k0Sq = x0 * x0 + y0 * y0;
        if (k0Sq >= maxK0Sq) continue;
        const k1Sq = lx * lx * invRx4 + ly * ly * invRy4;
        const k0 = Math.sqrt(k0Sq);
        const rawDist = k1Sq === 0 ? negMinR : (k0 * (k0 - 1)) / Math.sqrt(k1Sq);
        const dist = rawDist * scale;
        let cover: number;
        if (softPx > 0) {
          cover = dist <= 0 ? 1 : 1 - dist * invSoftPx;
          if (cover <= 0) continue;
          cover *= cover;
        } else {
          cover = 0.5 - dist;
          if (cover <= 0) continue;
          if (cover > 1) cover = 1;
        }
        const k = cover * base;
        data[off] = data[off]! + (r - data[off]!) * k;
        data[off + 1] = data[off + 1]! + (g - data[off + 1]!) * k;
        data[off + 2] = data[off + 2]! + (bl - data[off + 2]!) * k;
        if (coverage) coverage[idx] = coverage[idx]! + (255 - coverage[idx]!) * k;
      }
    }
  }

  /** Egg body: an ellipse whose lower half narrows. */
  egg(cx: number, cy: number, rx: number, ry: number, color: Rgb, o: FillOptions = DEFAULT_FILL): void {
    const [a, b, c, d, e, f] = this.m;
    const det = a * d - b * c;
    if (!det) return;
    const alpha = o.alpha ?? 1;
    const soft = o.soft ?? 0;
    const accent = o.accent ?? false;
    const scale = Math.sqrt(Math.abs(det));
    const softPx = soft * scale;
    const pad = softPx + 1.5;
    const { width, height, data, alpha: coverage } = this.c;
    const [px0, px1, py0, py1] = boundsOf(a, b, c, d, e, f, cx - rx, cy - ry, cx + rx, cy + ry, pad, width, height);
    if (px0 >= px1 || py0 >= py1) return;
    const [r, g, bl] = this.ink(color, accent);
    const base = alpha * this.style.opacity;
    const invDet = 1 / det;
    const aInv = a * invDet;
    const bInv = b * invDet;
    const cInv = c * invDet;
    const dInv = d * invDet;
    const invRx = 1 / rx;
    const invRy = 1 / ry;
    const negMinR = -Math.min(rx, ry);
    const invSoftPx = softPx > 0 ? 1 / softPx : 0;

    for (let py = py0; py < py1; py += 1) {
      const Y = py + 0.5 - f;
      const lxBase = -cInv * Y - cx;
      const lyBase = aInv * Y - cy;
      let idx = py * width + px0;
      let off = idx * 3;
      for (let px = px0; px < px1; px += 1, idx += 1, off += 3) {
        const X = px + 0.5 - e;
        const dx = dInv * X + lxBase;
        const dy = lyBase - bInv * X;
        const t = dy > 0 ? dy * invRy : 0;
        const k = 1 - 0.42 * t * t;
        const ex = dx / k;
        const x0 = ex * invRx;
        const y0 = dy * invRy;
        const k0 = Math.sqrt(x0 * x0 + y0 * y0);
        const x1 = x0 * invRx;
        const y1 = y0 * invRy;
        const k1 = Math.sqrt(x1 * x1 + y1 * y1);
        const rawDist = (k1 === 0 ? negMinR : (k0 * (k0 - 1)) / k1) * (k < 1 ? k : 1);
        const dist = rawDist * scale;
        let cover: number;
        if (softPx > 0) {
          cover = dist <= 0 ? 1 : 1 - dist * invSoftPx;
          if (cover <= 0) continue;
          cover *= cover;
        } else {
          cover = 0.5 - dist;
          if (cover <= 0) continue;
          if (cover > 1) cover = 1;
        }
        const blend = cover * base;
        data[off] = data[off]! + (r - data[off]!) * blend;
        data[off + 1] = data[off + 1]! + (g - data[off + 1]!) * blend;
        data[off + 2] = data[off + 2]! + (bl - data[off + 2]!) * blend;
        if (coverage) coverage[idx] = coverage[idx]! + (255 - coverage[idx]!) * blend;
      }
    }
  }

  rrect(x0: number, y0: number, x1: number, y1: number, radius: number, color: Rgb, o: FillOptions = DEFAULT_FILL): void {
    const [a, b, c, d, e, f] = this.m;
    const det = a * d - b * c;
    if (!det) return;
    const alpha = o.alpha ?? 1;
    const soft = o.soft ?? 0;
    const accent = o.accent ?? false;
    const scale = Math.sqrt(Math.abs(det));
    const softPx = soft * scale;
    const pad = softPx + 1.5;
    const { width, height, data, alpha: coverage } = this.c;
    const [px0, px1, py0, py1] = boundsOf(a, b, c, d, e, f, x0, y0, x1, y1, pad, width, height);
    if (px0 >= px1 || py0 >= py1) return;
    const [r, g, bl] = this.ink(color, accent);
    const base = alpha * this.style.opacity;
    const invDet = 1 / det;
    const aInv = a * invDet;
    const bInv = b * invDet;
    const cInv = c * invDet;
    const dInv = d * invDet;
    const cx = (x0 + x1) * 0.5;
    const cy = (y0 + y1) * 0.5;
    const hw = (x1 - x0) * 0.5;
    const hh = (y1 - y0) * 0.5;
    const cr = Math.min(radius, hw, hh);
    const bx = hw - cr;
    const by = hh - cr;
    const invSoftPx = softPx > 0 ? 1 / softPx : 0;

    if (b === 0 && c === 0 && softPx === 0) {
      const xStart = px0 + 0.5 - e;
      for (let py = py0; py < py1; py += 1) {
        const ly = aInv * (py + 0.5 - f);
        const qy = Math.abs(ly - cy) - by;
        const oy = qy > 0 ? qy : 0;
        const oySq = oy * oy;
        let lx = dInv * xStart;
        let idx = py * width + px0;
        let off = idx * 3;
        for (let px = px0; px < px1; px += 1, lx += dInv, idx += 1, off += 3) {
          const qx = Math.abs(lx - cx) - bx;
          const ox = qx > 0 ? qx : 0;
          const rawDist = (ox > 0 || oy > 0 ? Math.sqrt(ox * ox + oySq) : 0) + Math.min(qx > qy ? qx : qy, 0) - cr;
          let cover = 0.5 - rawDist * scale;
          if (cover <= 0) continue;
          if (cover > 1) cover = 1;
          const k = cover * base;
          data[off] = data[off]! + (r - data[off]!) * k;
          data[off + 1] = data[off + 1]! + (g - data[off + 1]!) * k;
          data[off + 2] = data[off + 2]! + (bl - data[off + 2]!) * k;
          if (coverage) coverage[idx] = coverage[idx]! + (255 - coverage[idx]!) * k;
        }
      }
      return;
    }

    for (let py = py0; py < py1; py += 1) {
      const Y = py + 0.5 - f;
      const lxBase = -cInv * Y;
      const lyBase = aInv * Y;
      let idx = py * width + px0;
      let off = idx * 3;
      for (let px = px0; px < px1; px += 1, idx += 1, off += 3) {
        const X = px + 0.5 - e;
        const qx = Math.abs(dInv * X + lxBase - cx) - bx;
        const qy = Math.abs(lyBase - bInv * X - cy) - by;
        const ox = qx > 0 ? qx : 0;
        const oy = qy > 0 ? qy : 0;
        const dist = (Math.sqrt(ox * ox + oy * oy) + Math.min(qx > qy ? qx : qy, 0) - cr) * scale;
        let cover: number;
        if (softPx > 0) {
          cover = dist <= 0 ? 1 : 1 - dist * invSoftPx;
          if (cover <= 0) continue;
          cover *= cover;
        } else {
          cover = 0.5 - dist;
          if (cover <= 0) continue;
          if (cover > 1) cover = 1;
        }
        const k = cover * base;
        data[off] = data[off]! + (r - data[off]!) * k;
        data[off + 1] = data[off + 1]! + (g - data[off + 1]!) * k;
        data[off + 2] = data[off + 2]! + (bl - data[off + 2]!) * k;
        if (coverage) coverage[idx] = coverage[idx]! + (255 - coverage[idx]!) * k;
      }
    }
  }

  capsule(ax: number, ay: number, bx: number, by: number, radius: number, color: Rgb, o: FillOptions = DEFAULT_FILL): void {
    const [a, b, c, d, e, f] = this.m;
    const det = a * d - b * c;
    if (!det) return;
    const alpha = o.alpha ?? 1;
    const soft = o.soft ?? 0;
    const accent = o.accent ?? false;
    const scale = Math.sqrt(Math.abs(det));
    const softPx = soft * scale;
    const pad = softPx + 1.5;
    const { width, height, data, alpha: coverage } = this.c;
    const x0 = (ax < bx ? ax : bx) - radius;
    const y0 = (ay < by ? ay : by) - radius;
    const x1 = (ax > bx ? ax : bx) + radius;
    const y1 = (ay > by ? ay : by) + radius;
    const [px0, px1, py0, py1] = boundsOf(a, b, c, d, e, f, x0, y0, x1, y1, pad, width, height);
    if (px0 >= px1 || py0 >= py1) return;
    const [r, g, bl] = this.ink(color, accent);
    const base = alpha * this.style.opacity;
    const invDet = 1 / det;
    const aInv = a * invDet;
    const bInv = b * invDet;
    const cInv = c * invDet;
    const dInv = d * invDet;
    const ex = bx - ax;
    const ey = by - ay;
    const invLenSq = 1 / (ex * ex + ey * ey || 1);
    const maxLocal = radius + (softPx > 0 ? soft : 0.5 / scale);
    const maxLocalSq = maxLocal * maxLocal;
    const invSoftPx = softPx > 0 ? 1 / softPx : 0;

    for (let py = py0; py < py1; py += 1) {
      const Y = py + 0.5 - f;
      const lxBase = -cInv * Y - ax;
      const lyBase = aInv * Y - ay;
      let idx = py * width + px0;
      let off = idx * 3;
      for (let px = px0; px < px1; px += 1, idx += 1, off += 3) {
        const X = px + 0.5 - e;
        const pxx = dInv * X + lxBase;
        const pyy = lyBase - bInv * X;
        let h = (pxx * ex + pyy * ey) * invLenSq;
        if (h < 0) h = 0;
        else if (h > 1) h = 1;
        const dx = pxx - ex * h;
        const dy = pyy - ey * h;
        const dSq = dx * dx + dy * dy;
        if (dSq >= maxLocalSq) continue;
        const dist = (Math.sqrt(dSq) - radius) * scale;
        let cover: number;
        if (softPx > 0) {
          cover = dist <= 0 ? 1 : 1 - dist * invSoftPx;
          if (cover <= 0) continue;
          cover *= cover;
        } else {
          cover = 0.5 - dist;
          if (cover <= 0) continue;
          if (cover > 1) cover = 1;
        }
        const k = cover * base;
        data[off] = data[off]! + (r - data[off]!) * k;
        data[off + 1] = data[off + 1]! + (g - data[off + 1]!) * k;
        data[off + 2] = data[off + 2]! + (bl - data[off + 2]!) * k;
        if (coverage) coverage[idx] = coverage[idx]! + (255 - coverage[idx]!) * k;
      }
    }
  }

  poly(points: ReadonlyArray<Point>, color: Rgb, o: FillOptions = DEFAULT_FILL, round = 0): void {
    const n = points.length;
    if (n === 0) return;
    const [a, b, c, d, e, f] = this.m;
    const det = a * d - b * c;
    if (!det) return;
    const alpha = o.alpha ?? 1;
    const soft = o.soft ?? 0;
    const accent = o.accent ?? false;
    const scale = Math.sqrt(Math.abs(det));
    const softPx = soft * scale;
    const pad = softPx + 1.5;

    let minX = points[0]![0];
    let maxX = minX;
    let minY = points[0]![1];
    let maxY = minY;
    for (let i = 1; i < n; i += 1) {
      const px = points[i]![0];
      const py = points[i]![1];
      if (px < minX) minX = px;
      if (px > maxX) maxX = px;
      if (py < minY) minY = py;
      if (py > maxY) maxY = py;
    }
    const { width, height, data, alpha: coverage } = this.c;
    const [px0, px1, py0, py1] = boundsOf(a, b, c, d, e, f, minX - round, minY - round, maxX + round, maxY + round, pad, width, height);
    if (px0 >= px1 || py0 >= py1) return;
    const [r, g, bl] = this.ink(color, accent);
    const base = alpha * this.style.opacity;
    const invDet = 1 / det;
    const aInv = a * invDet;
    const bInv = b * invDet;
    const cInv = c * invDet;
    const dInv = d * invDet;
    const invSoftPx = softPx > 0 ? 1 / softPx : 0;

    // Precompute edge vectors and inverse squared lengths once outside the pixel loop.
    const vx = n <= POLY_SCRATCH_CAP ? polyVx : new Float64Array(n);
    const vy = n <= POLY_SCRATCH_CAP ? polyVy : new Float64Array(n);
    const vjY = n <= POLY_SCRATCH_CAP ? polyVjY : new Float64Array(n);
    const exArr = n <= POLY_SCRATCH_CAP ? polyEx : new Float64Array(n);
    const eyArr = n <= POLY_SCRATCH_CAP ? polyEy : new Float64Array(n);
    const invLenSqArr = n <= POLY_SCRATCH_CAP ? polyInvLenSq : new Float64Array(n);
    for (let i = 0, j = n - 1; i < n; j = i, i += 1) {
      const xi = points[i]![0];
      const yi = points[i]![1];
      const ex = points[j]![0] - xi;
      const ey = points[j]![1] - yi;
      vx[i] = xi;
      vy[i] = yi;
      vjY[i] = points[j]![1];
      exArr[i] = ex;
      eyArr[i] = ey;
      invLenSqArr[i] = 1 / (ex * ex + ey * ey);
    }

    const v0x = vx[0]!;
    const v0y = vy[0]!;
    for (let py = py0; py < py1; py += 1) {
      const Y = py + 0.5 - f;
      const lxBase = -cInv * Y;
      const lyBase = aInv * Y;
      let idx = py * width + px0;
      let off = idx * 3;
      for (let px = px0; px < px1; px += 1, idx += 1, off += 3) {
        const X = px + 0.5 - e;
        const lx = dInv * X + lxBase;
        const ly = lyBase - bInv * X;
        const d0x = lx - v0x;
        const d0y = ly - v0y;
        let minDistSq = d0x * d0x + d0y * d0y;
        let sign = 1;
        for (let i = 0; i < n; i += 1) {
          const ex = exArr[i]!;
          const ey = eyArr[i]!;
          const wx = lx - vx[i]!;
          const wy = ly - vy[i]!;
          let h = (wx * ex + wy * ey) * invLenSqArr[i]!;
          if (h < 0) h = 0;
          else if (h > 1) h = 1;
          const dx = wx - ex * h;
          const dy = wy - ey * h;
          const dSq = dx * dx + dy * dy;
          if (dSq < minDistSq) minDistSq = dSq;
          const c1 = ly >= vy[i]!;
          const c2 = ly < vjY[i]!;
          const c3 = ex * wy > ey * wx;
          if ((c1 && c2 && c3) || (!c1 && !c2 && !c3)) sign = -sign;
        }
        const dist = (sign * Math.sqrt(minDistSq) - round) * scale;
        let cover: number;
        if (softPx > 0) {
          cover = dist <= 0 ? 1 : 1 - dist * invSoftPx;
          if (cover <= 0) continue;
          cover *= cover;
        } else {
          cover = 0.5 - dist;
          if (cover <= 0) continue;
          if (cover > 1) cover = 1;
        }
        const k = cover * base;
        data[off] = data[off]! + (r - data[off]!) * k;
        data[off + 1] = data[off + 1]! + (g - data[off + 1]!) * k;
        data[off + 2] = data[off + 2]! + (bl - data[off + 2]!) * k;
        if (coverage) coverage[idx] = coverage[idx]! + (255 - coverage[idx]!) * k;
      }
    }
  }
}
