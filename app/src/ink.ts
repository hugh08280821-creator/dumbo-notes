import { getStroke, type StrokeOptions } from 'perfect-freehand';

export type InkTool = 'pen' | 'highlighter';
export type Tool = InkTool | 'eraser';

/**
 * One stroke. Coordinates are normalized to the page: x / pageWidth, y / pageHeight,
 * so the same stroke lands on the same spot on any device or zoom level.
 * `size` is a fraction of the page width. `pr` = 1 when real pen pressure was recorded.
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

export function newId(): string {
  if (typeof crypto !== 'undefined' && 'randomUUID' in crypto) return crypto.randomUUID();
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 10);
}

function options(s: Stroke, pxSize: number, last: boolean): StrokeOptions {
  if (s.tool === 'highlighter') {
    return { size: pxSize, thinning: 0, smoothing: 0.5, streamline: 0.3, simulatePressure: false, last };
  }
  return {
    size: pxSize,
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

function outlineToPath(outline: number[][]): Path2D {
  const path = new Path2D();
  const n = outline.length;
  if (n < 2) return path;
  path.moveTo(outline[0][0], outline[0][1]);
  for (let i = 1; i < n; i++) {
    const [x0, y0] = outline[i];
    const [x1, y1] = outline[(i + 1) % n];
    path.quadraticCurveTo(x0, y0, (x0 + x1) / 2, (y0 + y1) / 2);
  }
  path.closePath();
  return path;
}

const pathCache = new WeakMap<Stroke, { w: number; h: number; path: Path2D }>();

/** Build the filled outline of a stroke in canvas pixels (w × h = canvas size). */
export function strokePath(s: Stroke, w: number, h: number, extra?: number[][], last = true): Path2D {
  if (!extra) {
    const c = pathCache.get(s);
    if (c && c.w === w && c.h === h) return c.path;
  }
  const src = extra ? s.points.concat(extra) : s.points;
  const pts = src.map((p) => [p[0] * w, p[1] * h, p[2]]);
  const path = outlineToPath(getStroke(pts, options(s, s.size * w, last)));
  if (!extra) pathCache.set(s, { w, h, path });
  return path;
}

export const HIGHLIGHT_ALPHA = 0.35;

/** Redraw every stroke of a page: highlighter under pen, like a real marker. */
export function drawStrokes(ctx: CanvasRenderingContext2D, strokes: Stroke[], w: number, h: number) {
  ctx.clearRect(0, 0, w, h);
  ctx.globalAlpha = HIGHLIGHT_ALPHA;
  for (const s of strokes) {
    if (s.tool !== 'highlighter') continue;
    ctx.fillStyle = s.color;
    ctx.fill(strokePath(s, w, h));
  }
  ctx.globalAlpha = 1;
  for (const s of strokes) {
    if (s.tool !== 'pen') continue;
    ctx.fillStyle = s.color;
    ctx.fill(strokePath(s, w, h));
  }
}

/**
 * Does a circle at (x, y) touch the stroke? Works in "page widths" so
 * distances are the same horizontally and vertically (aspect = height / width).
 */
export function hitStroke(s: Stroke, x: number, y: number, r: number, aspect: number): boolean {
  const rr = r + s.size / 2;
  const py = y * aspect;
  const pts = s.points;
  for (let i = 0; i < pts.length; i++) {
    const ax = pts[i][0];
    const ay = pts[i][1] * aspect;
    if (i === 0) {
      if (Math.hypot(ax - x, ay - py) <= rr) return true;
      continue;
    }
    const bx = pts[i - 1][0];
    const by = pts[i - 1][1] * aspect;
    const dx = ax - bx;
    const dy = ay - by;
    const len2 = dx * dx + dy * dy;
    const t = len2 === 0 ? 0 : Math.max(0, Math.min(1, ((x - bx) * dx + (py - by) * dy) / len2));
    if (Math.hypot(bx + t * dx - x, by + t * dy - py) <= rr) return true;
  }
  return false;
}

/** Bounding box of a stroke in normalized page coordinates. */
export function strokeBounds(s: Stroke): [number, number, number, number] {
  let x0 = 1, y0 = 1, x1 = 0, y1 = 0;
  for (const [x, y] of s.points) {
    if (x < x0) x0 = x;
    if (y < y0) y0 = y;
    if (x > x1) x1 = x;
    if (y > y1) y1 = y;
  }
  return [x0, y0, x1 - x0, y1 - y0];
}
