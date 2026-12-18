import { getStroke, type StrokeOptions } from 'perfect-freehand';

export type InkTool = 'pen' | 'ballpoint' | 'highlighter';
export type Tool = InkTool | 'eraser' | 'lasso' | 'text';

/**
 * One stroke. Coordinates are normalized to the page: x / pageWidth, y / pageHeight,
 * so the same stroke lands on the same spot on any device or zoom level.
 * `size` is a fraction of the page width. `pr` = 1 when real pen pressure was recorded.
 *  - pen: fountain/ink pen, width follows pressure
 *  - ballpoint: constant width
 *  - highlighter: wide, translucent, constant width
 */
export interface Stroke {
  id: string;
  tool: InkTool;
  color: string;
  size: number;
  pr: 0 | 1;
  points: number[][]; // [x, y, pressure]
  t: number; // created (ms epoch)
}

/** Ink is drawn as SVG in a page-sized box UNITS wide, so it stays sharp at any zoom. */
export const UNITS = 1000;

export function newId(): string {
  if (typeof crypto !== 'undefined' && 'randomUUID' in crypto) return crypto.randomUUID();
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 10);
}

function options(s: Stroke, last: boolean): StrokeOptions {
  const size = s.size * UNITS;
  if (s.tool === 'highlighter') {
    return { size, thinning: 0, smoothing: 0.5, streamline: 0.3, simulatePressure: false, last };
  }
  if (s.tool === 'ballpoint') {
    return { size, thinning: 0, smoothing: 0.5, streamline: 0.22, simulatePressure: false, last };
  }
  return {
    size,
    thinning: 0.6,
    smoothing: 0.5,
    streamline: 0.22, // low streamline = less visual lag behind the pencil tip
    simulatePressure: s.pr === 0,
    easing: (t) => t,
    start: { taper: 0, cap: true },
    end: { taper: 0, cap: true },
    last,
  };
}

const f = (n: number) => (Math.round(n * 100) / 100).toString();

function outlineToD(pts: number[][]): string {
  const n = pts.length;
  if (n < 4) return '';
  let a = pts[0];
  let b = pts[1];
  const c = pts[2];
  let d = `M${f(a[0])},${f(a[1])}Q${f(b[0])},${f(b[1])} ${f((b[0] + c[0]) / 2)},${f((b[1] + c[1]) / 2)}T`;
  for (let i = 2; i < n - 1; i++) {
    a = pts[i];
    b = pts[i + 1];
    d += `${f((a[0] + b[0]) / 2)},${f((a[1] + b[1]) / 2)} `;
  }
  return d + 'Z';
}

const dCache = new WeakMap<Stroke, { H: number; d: string }>();

/** SVG path data for a stroke on a page whose box is UNITS × H. */
export function strokeD(s: Stroke, H: number, extra?: number[][], last = true): string {
  if (!extra) {
    const c = dCache.get(s);
    if (c && c.H === H) return c.d;
  }
  const src = extra && extra.length ? s.points.concat(extra) : s.points;
  const pts = src.map((p) => [p[0] * UNITS, p[1] * H, p[2]]);
  const d = outlineToD(getStroke(pts, options(s, last)));
  if (!extra) dCache.set(s, { H, d });
  return d;
}

export const HIGHLIGHT_ALPHA = 0.35;

// ---------- geometry (all in "page widths": y is multiplied by aspect = h / w) ----------

function segDist(px: number, py: number, ax: number, ay: number, bx: number, by: number) {
  const dx = bx - ax;
  const dy = by - ay;
  const len2 = dx * dx + dy * dy;
  const t = len2 === 0 ? 0 : Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / len2));
  return Math.hypot(ax + t * dx - px, ay + t * dy - py);
}

/** Does a circle at (x, y) with radius r touch the stroke? */
export function hitStroke(s: Stroke, x: number, y: number, r: number, aspect: number): boolean {
  const rr = r + s.size / 2;
  const py = y * aspect;
  const pts = s.points;
  if (pts.length === 1) return Math.hypot(pts[0][0] - x, pts[0][1] * aspect - py) <= rr;
  for (let i = 1; i < pts.length; i++) {
    if (segDist(x, py, pts[i - 1][0], pts[i - 1][1] * aspect, pts[i][0], pts[i][1] * aspect) <= rr) return true;
  }
  return false;
}

/** Insert points so that no two neighbours are farther apart than `step` page widths. */
function densify(points: number[][], step: number, aspect: number): number[][] {
  const out: number[][] = [points[0]];
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1];
    const b = points[i];
    const dist = Math.hypot(b[0] - a[0], (b[1] - a[1]) * aspect);
    const n = Math.ceil(dist / step);
    for (let k = 1; k < n; k++) {
      const t = k / n;
      out.push([a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t]);
    }
    out.push(b);
  }
  return out;
}

/**
 * Partial eraser: cut away the part of the stroke inside the circle.
 * Returns null when the stroke is untouched, otherwise the remaining pieces (maybe none).
 */
export function eraseFromStroke(s: Stroke, x: number, y: number, r: number, aspect: number): Stroke[] | null {
  if (!hitStroke(s, x, y, r, aspect)) return null;
  const rr = r + s.size / 2;
  const py = y * aspect;
  const pts = densify(s.points, Math.max(r / 3, 0.0008), aspect);
  const pieces: Stroke[] = [];
  let run: number[][] = [];
  const flush = () => {
    if (run.length >= 2) pieces.push({ ...s, id: newId(), points: run });
    run = [];
  };
  for (const p of pts) {
    if (Math.hypot(p[0] - x, p[1] * aspect - py) <= rr) flush();
    else run.push(p);
  }
  flush();
  return pieces;
}

/** Bounding box of a stroke's centre line in normalized page coordinates. */
export function strokeBounds(s: Stroke): [number, number, number, number] {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const [x, y] of s.points) {
    if (x < x0) x0 = x;
    if (y < y0) y0 = y;
    if (x > x1) x1 = x;
    if (y > y1) y1 = y;
  }
  return [x0, y0, x1 - x0, y1 - y0];
}

/**
 * A picture placed on a page (e.g. a pasted capture). Position and size are normalized
 * to the page like strokes; `blob` is the key of the PNG stored on this device.
 */
export interface ImageItem {
  id: string;
  blob: string;
  x: number;
  y: number;
  w: number;
  h: number;
  t: number;
}

/** Anything with a normalized rectangle (images, text boxes). */
export interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}

export function imageInLasso(im: Box, poly: number[][]): boolean {
  return pointInPolygon(im.x + im.w / 2, im.y + im.h / 2, poly);
}

/** Bounds of several strokes (including their ink width) and images. */
export function inkBounds(strokes: Stroke[], aspect: number, images: Box[] = []): [number, number, number, number] {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const im of images) {
    x0 = Math.min(x0, im.x);
    y0 = Math.min(y0, im.y);
    x1 = Math.max(x1, im.x + im.w);
    y1 = Math.max(y1, im.y + im.h);
  }
  for (const s of strokes) {
    const [bx, by, bw, bh] = strokeBounds(s);
    const px = s.size / 2;
    const py = s.size / 2 / aspect;
    x0 = Math.min(x0, bx - px);
    y0 = Math.min(y0, by - py);
    x1 = Math.max(x1, bx + bw + px);
    y1 = Math.max(y1, by + bh + py);
  }
  return [x0, y0, x1 - x0, y1 - y0];
}

export function pointInPolygon(x: number, y: number, poly: number[][]): boolean {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [xi, yi] = poly[i];
    const [xj, yj] = poly[j];
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

/** A stroke is lassoed when at least half of its points are inside the loop. */
export function strokeInLasso(s: Stroke, poly: number[][]): boolean {
  const step = Math.max(1, Math.floor(s.points.length / 24));
  let total = 0;
  let inside = 0;
  for (let i = 0; i < s.points.length; i += step) {
    total++;
    if (pointInPolygon(s.points[i][0], s.points[i][1], poly)) inside++;
  }
  return inside / total >= 0.5;
}

/**
 * Straight line from a to b (normalized page coords). Snaps to 0°/45°/90°… when within 4°,
 * and fills in evenly spaced points so the line renders with a steady width.
 */
export function linePoints(a: number[], b: number[], aspect: number): number[][] {
  let dx = b[0] - a[0];
  let dy = (b[1] - a[1]) * aspect;
  const len = Math.hypot(dx, dy);
  if (len > 0) {
    const ang = Math.atan2(dy, dx);
    const snap = Math.round(ang / (Math.PI / 4)) * (Math.PI / 4);
    if (Math.abs(ang - snap) < (4 * Math.PI) / 180) {
      dx = Math.cos(snap) * len;
      dy = Math.sin(snap) * len;
    }
  }
  const n = Math.max(2, Math.ceil(len / 0.004) + 1);
  const out: number[][] = [];
  for (let i = 0; i < n; i++) {
    const t = i / (n - 1);
    out.push([a[0] + dx * t, a[1] + (dy * t) / aspect, 0.5]);
  }
  return out;
}

/**
 * Is this freehand stroke close enough to a straight line to snap it?
 * Every point must stay within 12% of the chord length from the chord, and the chord
 * must be at least 1.5% of the page width (so pausing mid-letter never straightens it).
 */
export function nearlyStraight(points: number[][], aspect: number): boolean {
  if (points.length < 2) return false;
  const [ax, ay0] = points[0];
  const [bx, by0] = points[points.length - 1];
  const ay = ay0 * aspect;
  const by = by0 * aspect;
  const len = Math.hypot(bx - ax, by - ay);
  if (len < 0.015) return false;
  const tol = len * 0.12;
  return points.every(([x, y]) => segDist(x, y * aspect, ax, ay, bx, by) <= tol);
}

const r5 = (n: number) => Math.round(n * 1e5) / 1e5;

/** New stroke with every point mapped through fn and the width scaled by k. */
export function mapStroke(s: Stroke, fn: (x: number, y: number) => [number, number], k = 1, keepId = true): Stroke {
  return {
    ...s,
    id: keepId ? s.id : newId(),
    size: s.size * k,
    points: s.points.map((p) => {
      const [x, y] = fn(p[0], p[1]);
      return [r5(x), r5(y), p[2]];
    }),
  };
}
