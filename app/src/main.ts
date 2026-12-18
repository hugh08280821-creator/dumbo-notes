import './style.css';
import * as pdfjs from 'pdfjs-dist/legacy/build/pdf.mjs';
import workerUrl from 'pdfjs-dist/legacy/build/pdf.worker.min.mjs?url';
import type { PDFDocumentProxy, PDFPageProxy, RenderTask } from 'pdfjs-dist/legacy/build/pdf.mjs';
import {
  eraseFromStroke,
  HIGHLIGHT_ALPHA,
  hitStroke,
  imageInLasso,
  inkBounds,
  linePoints,
  mapStroke,
  nearlyStraight,
  newId,
  strokeBounds,
  strokeD,
  strokeInLasso,
  UNITS,
  type ImageItem,
  type InkTool,
  type Stroke,
  type Tool,
} from './ink';
import { icons } from './icons';
import { imageBlob, imageURL, putImage } from './images';
import { closePalette, HL_PRESETS, openPalette, PEN_PRESETS } from './palette';
import { kvGet, kvSet, requestPersistence } from './store';

pdfjs.GlobalWorkerOptions.workerSrc = workerUrl;
const asset = (p: string) => new URL(import.meta.env.BASE_URL + p, location.href).href;
const SVG_NS = 'http://www.w3.org/2000/svg';

// ---------- settings ----------
const PEN_SIZES = [0.0018, 0.003, 0.005]; // fraction of page width
const HL_SIZES = [0.012, 0.018, 0.026];
const ERASER_SIZES = [0.006, 0.012, 0.024];
const MAX_BASE_PIXELS = 4_500_000; // whole-page PDF bitmap; sharper detail is rendered for the visible area
const HOLD_MS = 300; // hold the pencil still this long at the start, then move → straight line
const END_HOLD_MS = 500; // pause this long at the end of a nearly straight stroke → it snaps straight
const HOLD_SLOP = 4; // css px of jitter allowed while holding

interface Settings {
  tool: Tool;
  penColors: string[];
  penIdx: number;
  hlColors: string[];
  hlIdx: number;
  penSize: number;
  hlSize: number;
  eraserSize: number;
  eraserMode: 'stroke' | 'partial';
  lassoMode: 'free' | 'rect';
  finger: boolean;
}
const settings: Settings = {
  tool: 'pen',
  penColors: ['#1c1c1e', '#2f5fd0', '#d63a3a', '#1f8a4c'],
  penIdx: 0,
  hlColors: ['#ffd60a', '#7bdc6b', '#ff8fc7', '#6cc4ff'],
  hlIdx: 0,
  penSize: 1,
  hlSize: 1,
  eraserSize: 1,
  eraserMode: 'stroke',
  lassoMode: 'free',
  finger: false,
  ...JSON.parse(localStorage.getItem('dn-settings2') || '{}'),
};
const saveSettings = () => localStorage.setItem('dn-settings2', JSON.stringify(settings));

// ---------- DOM ----------
const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const scroller = $<HTMLElement>('scroller');
const pagesEl = $<HTMLDivElement>('pages');
const statusPos = $<HTMLSpanElement>('status-pos');
const statusRate = $<HTMLSpanElement>('status-rate');
const statusSave = $<HTMLSpanElement>('status-save');
const fileInput = $<HTMLInputElement>('file-input');

// ---------- document state ----------
interface PageView {
  index: number;
  wPt: number;
  hPt: number;
  H: number; // ink box height in UNITS
  el: HTMLDivElement;
  pdfCanvas: HTMLCanvasElement;
  detail: HTMLCanvasElement | null;
  detailKey: string;
  detailTask?: RenderTask;
  svg: SVGSVGElement;
  imgG: SVGGElement;
  hlG: SVGGElement;
  penG: SVGGElement;
  uiG: SVGGElement;
  els: Map<string, SVGElement>;
  built: boolean;
  visible: boolean;
  renderedAt: string;
  task?: RenderTask;
  strokes: Stroke[];
  images: ImageItem[];
}

let loadingTask: ReturnType<typeof pdfjs.getDocument> | null = null;
let pdfDoc: PDFDocumentProxy | null = null;
let docKey = '';
let docName = '';
let pages: PageView[] = [];
let zoom = 1;
const pageCache = new Map<number, Promise<PDFPageProxy>>();

/** Undo works on whole-page snapshots: simple and right for every kind of edit. */
interface Snap {
  strokes: Stroke[];
  images: ImageItem[];
}
interface Op {
  changes: { page: number; before: Snap; after: Snap }[];
}
const snap = (pv: PageView): Snap => ({ strokes: pv.strokes.slice(), images: pv.images.slice() });
let undoStack: Op[] = [];
let redoStack: Op[] = [];

// ---------- layout ----------
const dpr = () => Math.min(window.devicePixelRatio || 1, 3);
const baseWidth = () => Math.max(280, Math.min(scroller.clientWidth - 32, 1400));
const cssWidth = () => baseWidth() * zoom;

function fullPixelSize(pv: PageView): [number, number] {
  const w = cssWidth() * dpr();
  return [w, (w * pv.hPt) / pv.wPt];
}

function basePixelSize(pv: PageView): [number, number] {
  let [w, h] = fullPixelSize(pv);
  const area = w * h;
  if (area > MAX_BASE_PIXELS) {
    const k = Math.sqrt(MAX_BASE_PIXELS / area);
    w *= k;
    h *= k;
  }
  return [Math.round(w), Math.round(h)];
}

function layoutPages() {
  const w = cssWidth();
  for (const pv of pages) {
    pv.el.style.width = `${w}px`;
    pv.el.style.height = `${(w * pv.hPt) / pv.wPt}px`;
  }
  $('btn-zoom-reset').textContent = `${Math.round(zoom * 100)}%`;
}

function getPage(i: number) {
  let p = pageCache.get(i);
  if (!p) {
    p = pdfDoc!.getPage(i + 1);
    pageCache.set(i, p);
  }
  return p;
}

// ---------- ink (SVG, resolution independent) ----------
function svgEl<K extends keyof SVGElementTagNameMap>(tag: K, attrs: Record<string, string> = {}) {
  const el = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
  return el;
}

function pathFor(pv: PageView, s: Stroke): SVGPathElement {
  const p = svgEl('path', { d: strokeD(s, pv.H), fill: s.color });
  p.dataset.id = s.id;
  return p;
}

function addInk(pv: PageView, s: Stroke) {
  if (!pv.built) return;
  const p = pathFor(pv, s);
  pv.els.set(s.id, p);
  (s.tool === 'highlighter' ? pv.hlG : pv.penG).append(p);
}

function removeInk(pv: PageView, s: { id: string }) {
  pv.els.get(s.id)?.remove();
  pv.els.delete(s.id);
}

function imageEl(pv: PageView, im: ImageItem): SVGImageElement {
  const el = svgEl('image', {
    x: String(im.x * UNITS),
    y: String(im.y * pv.H),
    width: String(im.w * UNITS),
    height: String(im.h * pv.H),
    preserveAspectRatio: 'none',
  });
  el.dataset.id = im.id;
  imageURL(im.blob).then((u) => u && el.setAttribute('href', u));
  return el;
}

function addImage(pv: PageView, im: ImageItem) {
  if (!pv.built) return;
  const el = imageEl(pv, im);
  pv.els.set(im.id, el);
  pv.imgG.append(el);
}

function buildInk(pv: PageView) {
  pv.imgG.replaceChildren();
  pv.hlG.replaceChildren();
  pv.penG.replaceChildren();
  pv.els.clear();
  pv.built = true;
  for (const im of pv.images) addImage(pv, im);
  for (const s of pv.strokes) addInk(pv, s);
}

// ---------- PDF rendering ----------
function releasePage(pv: PageView) {
  pv.task?.cancel();
  pv.task = undefined;
  pv.pdfCanvas.width = pv.pdfCanvas.height = 0;
  pv.renderedAt = '';
  dropDetail(pv);
  pv.imgG.replaceChildren();
  pv.hlG.replaceChildren();
  pv.penG.replaceChildren();
  pv.els.clear();
  pv.built = false;
}

async function renderPage(pv: PageView) {
  if (!pdfDoc || !pv.visible) return;
  if (!pv.built) buildInk(pv);
  const [w, h] = basePixelSize(pv);
  const key = `${w}x${h}`;
  if (pv.renderedAt === key || pv.task) return;
  const page = await getPage(pv.index);
  if (!pv.visible) return;
  // Render into a fresh canvas and swap it in when done, so zooming never flashes white.
  const canvas = document.createElement('canvas');
  canvas.className = 'pdf-layer';
  canvas.width = w;
  canvas.height = h;
  const task = page.render({ canvas, viewport: page.getViewport({ scale: w / pv.wPt }), background: '#ffffff' });
  pv.task = task;
  try {
    await task.promise;
    pv.el.replaceChild(canvas, pv.pdfCanvas);
    pv.pdfCanvas = canvas;
    pv.renderedAt = key;
  } catch {
    /* cancelled */
  } finally {
    if (pv.task === task) pv.task = undefined;
  }
  if (pv.visible && pv.renderedAt !== basePixelSize(pv).join('x')) renderPage(pv);
}

function dropDetail(pv: PageView) {
  pv.detailTask?.cancel();
  pv.detailTask = undefined;
  if (pv.detail) {
    pv.detail.width = pv.detail.height = 0;
    pv.detail.remove();
  }
  pv.detail = null;
  pv.detailKey = '';
}

/**
 * When zoomed in, the whole-page bitmap is capped (iPad memory), so render the part of
 * the page that is on screen again at full sharpness and lay it over the base bitmap.
 */
async function renderDetail(pv: PageView) {
  if (!pdfDoc || !pv.visible) return;
  const [fw, fh] = fullPixelSize(pv);
  if (fw * fh <= MAX_BASE_PIXELS * 1.02) return dropDetail(pv);
  const pr = pv.el.getBoundingClientRect();
  const sr = scroller.getBoundingClientRect();
  const left = Math.max(0, sr.left - pr.left);
  const top = Math.max(0, sr.top - pr.top);
  const right = Math.min(pr.width, sr.right - pr.left);
  const bottom = Math.min(pr.height, sr.bottom - pr.top);
  if (right <= left || bottom <= top) return dropDetail(pv);
  const d = dpr();
  const px = Math.floor(left * d);
  const py = Math.floor(top * d);
  const w = Math.ceil((right - left) * d);
  const h = Math.ceil((bottom - top) * d);
  const key = `${Math.round(fw)}:${px},${py},${w},${h}`;
  if (key === pv.detailKey) return;
  pv.detailTask?.cancel();
  const page = await getPage(pv.index);
  const canvas = document.createElement('canvas');
  canvas.className = 'pdf-detail';
  canvas.width = w;
  canvas.height = h;
  Object.assign(canvas.style, { left: `${px / d}px`, top: `${py / d}px`, width: `${w / d}px`, height: `${h / d}px` });
  const task = page.render({
    canvas,
    viewport: page.getViewport({ scale: fw / pv.wPt }),
    transform: [1, 0, 0, 1, -px, -py],
    background: '#ffffff',
  });
  pv.detailTask = task;
  try {
    await task.promise;
    if (!pv.visible) return;
    if (pv.detail) {
      pv.detail.width = pv.detail.height = 0;
      pv.detail.replaceWith(canvas);
    } else {
      pv.pdfCanvas.after(canvas);
    }
    pv.detail = canvas;
    pv.detailKey = key;
  } catch {
    /* cancelled */
  } finally {
    if (pv.detailTask === task) pv.detailTask = undefined;
  }
}

let rerenderTimer = 0;
function scheduleRerender(delay = 160) {
  clearTimeout(rerenderTimer);
  rerenderTimer = window.setTimeout(() => {
    for (const pv of pages) {
      if (!pv.visible) continue;
      renderPage(pv);
      renderDetail(pv);
    }
  }, delay);
}

const observer = new IntersectionObserver(
  (entries) => {
    for (const e of entries) {
      const pv = pages.find((p) => p.el === e.target);
      if (!pv) continue;
      pv.visible = e.isIntersecting;
      if (pv.visible) renderPage(pv);
      else releasePage(pv);
    }
    scheduleRerender();
  },
  { root: scroller, rootMargin: '60% 0px' },
);
scroller.addEventListener('scroll', () => scheduleRerender(), { passive: true });

async function openPdf(data: ArrayBuffer, name: string) {
  await saveNow();
  clearSelection();
  observer.disconnect();
  for (const pv of pages) releasePage(pv);
  pages = [];
  pageCache.clear();
  pagesEl.innerHTML = '';
  undoStack = [];
  redoStack = [];
  updateUndoButtons();
  await loadingTask?.destroy();

  loadingTask = pdfjs.getDocument({
    data: new Uint8Array(data.slice(0)),
    cMapUrl: asset('pdfjs/cmaps/'),
    cMapPacked: true,
    standardFontDataUrl: asset('pdfjs/standard_fonts/'),
    wasmUrl: asset('pdfjs/wasm/'),
    iccUrl: asset('pdfjs/iccs/'),
  });
  pdfDoc = await loadingTask.promise;
  docKey = 'ink:' + (pdfDoc.fingerprints[0] ?? name);
  docName = name;
  $('doc-name').textContent = name;
  document.title = `${name} · Dumbo Notes`;

  // v1 saved a bare stroke list per page; v2 saves { s: strokes, i: images }.
  const saved = await kvGet<{ pages: Record<number, Stroke[] | { s: Stroke[]; i: ImageItem[] }> }>(docKey);
  const savedPage = (i: number) => {
    const p = saved?.pages?.[i];
    if (!p) return { s: [], i: [] };
    return Array.isArray(p) ? { s: p, i: [] } : { s: p.s ?? [], i: p.i ?? [] };
  };
  const sizes = await Promise.all(
    Array.from({ length: pdfDoc.numPages }, async (_, i) => {
      const vp = (await getPage(i)).getViewport({ scale: 1 });
      return [vp.width, vp.height];
    }),
  );
  pages = sizes.map(([wPt, hPt], index) => {
    const H = (UNITS * hPt) / wPt;
    const el = document.createElement('div');
    el.className = 'page';
    el.dataset.index = String(index);
    const pdfCanvas = document.createElement('canvas');
    pdfCanvas.className = 'pdf-layer';
    const svg = svgEl('svg', { class: 'ink-layer', viewBox: `0 0 ${UNITS} ${H}`, preserveAspectRatio: 'none' });
    const imgG = svgEl('g');
    const hlG = svgEl('g', { opacity: String(HIGHLIGHT_ALPHA) });
    const penG = svgEl('g');
    const uiG = svgEl('g');
    svg.append(imgG, hlG, penG, uiG);
    const label = document.createElement('span');
    label.className = 'page-no';
    label.textContent = String(index + 1);
    el.append(pdfCanvas, svg, label);
    pagesEl.append(el);
    const sp = savedPage(index);
    return {
      index, wPt, hPt, H, el, pdfCanvas, detail: null, detailKey: '', svg, imgG, hlG, penG, uiG,
      els: new Map(), built: false, visible: false, renderedAt: '', strokes: sp.s, images: sp.i,
    };
  });
  layoutPages();
  scroller.scrollTo(0, 0);
  for (const pv of pages) observer.observe(pv.el);
  const total = pages.reduce((n, p) => n + p.strokes.length, 0);
  statusPos.textContent = total ? `저장된 획 ${total}개를 불러왔어요` : '펜슬로 써보세요';
}

// ---------- saving: right after every change, one write in flight at a time ----------
let dirty = false;
let saving: Promise<void> | null = null;
async function saveNow(): Promise<void> {
  if (saving) return saving;
  if (!dirty || !docKey) return;
  dirty = false;
  const data: Record<number, { s: Stroke[]; i: ImageItem[] }> = {};
  for (const pv of pages) if (pv.strokes.length || pv.images.length) data[pv.index] = { s: pv.strokes, i: pv.images };
  saving = kvSet(docKey, { v: 2, name: docName, updated: Date.now(), pages: data })
    .then(() => {
      statusSave.textContent = '이 기기에 저장됨';
    })
    .catch((err: Error) => {
      dirty = true;
      statusSave.textContent = '저장 실패: ' + err.message;
    })
    .finally(() => {
      saving = null;
      if (dirty) saveNow();
    });
  return saving;
}
function scheduleSave() {
  dirty = true;
  statusSave.textContent = '저장 중…';
  saveNow();
}
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') saveNow();
});
window.addEventListener('pagehide', () => saveNow());

// ---------- undo / redo ----------
function commit(changes: Op['changes']) {
  const same = <T>(a: T[], b: T[]) => a.length === b.length && a.every((x, i) => x === b[i]);
  const real = changes.filter((c) => !same(c.before.strokes, c.after.strokes) || !same(c.before.images, c.after.images));
  if (!real.length) return;
  undoStack.push({ changes: real });
  if (undoStack.length > 200) undoStack.shift();
  redoStack = [];
  updateUndoButtons();
  scheduleSave();
}

function applySnapshot(op: Op, reverse: boolean) {
  for (const c of op.changes) {
    const pv = pages[c.page];
    const s = reverse ? c.before : c.after;
    pv.strokes = s.strokes.slice();
    pv.images = s.images.slice();
    if (pv.built) buildInk(pv);
  }
  scheduleSave();
}

function undo() {
  clearSelection();
  const op = undoStack.pop();
  if (!op) return;
  applySnapshot(op, true);
  redoStack.push(op);
  updateUndoButtons();
}
function redo() {
  clearSelection();
  const op = redoStack.pop();
  if (!op) return;
  applySnapshot(op, false);
  undoStack.push(op);
  updateUndoButtons();
}
function updateUndoButtons() {
  ($('btn-undo') as HTMLButtonElement).disabled = !undoStack.length;
  ($('btn-redo') as HTMLButtonElement).disabled = !redoStack.length;
}

// ---------- pointer helpers ----------
function canDraw(e: PointerEvent) {
  if (e.pointerType === 'pen') return true;
  if (e.pointerType === 'mouse') return e.button === 0;
  return settings.finger && e.isPrimary;
}

function norm(e: { clientX: number; clientY: number }, rect: DOMRect): [number, number] {
  return [(e.clientX - rect.left) / rect.width, (e.clientY - rect.top) / rect.height];
}

function eventsOf(e: PointerEvent): PointerEvent[] {
  const list = e.getCoalescedEvents?.();
  return list && list.length ? list : [e];
}

const r5 = (n: number) => Math.round(n * 1e5) / 1e5;
const pageAt = (target: EventTarget | null) => {
  const el = (target as Element | null)?.closest?.<HTMLDivElement>('.page');
  return el ? pages[Number(el.dataset.index)] : undefined;
};

// ---------- drawing & erasing ----------
interface InkGesture {
  kind: 'ink';
  pointerId: number;
  pv: PageView;
  rect: DOMRect;
  stroke: Stroke;
  liveEl: SVGPathElement;
  downX: number;
  downY: number;
  moved: boolean;
  line: boolean;
  holdTimer: number;
  endTimer: number;
  anchorX: number; // where the pencil last came to rest (end-hold detection)
  anchorY: number;
  lastPt: number[];
  samples: number;
  started: number;
}
interface EraseGesture {
  kind: 'erase';
  pointerId: number;
  pv: PageView;
  rect: DOMRect;
  before: Snap;
  last: number[];
  cursor: SVGCircleElement;
}
interface LassoGesture {
  kind: 'lasso';
  pointerId: number;
  pv: PageView;
  rect: DOMRect;
  poly: number[][];
  path: SVGPathElement;
}
interface DragGesture {
  kind: 'drag';
  pointerId: number;
  mode: 'move' | 'scale';
  startX: number;
  startY: number;
  dx: number;
  dy: number;
  k: number;
  overlay: SVGSVGElement;
  originX: number; // selection top-left, viewport px
  originY: number;
}
interface RectGesture {
  kind: 'rect';
  pointerId: number;
  pv: PageView;
  rect: DOMRect;
  start: number[];
  end: number[];
  el: SVGRectElement;
}
let active: InkGesture | EraseGesture | LassoGesture | RectGesture | DragGesture | null = null;

function startInk(e: PointerEvent, pv: PageView) {
  const rect = pv.el.getBoundingClientRect();
  const tool = settings.tool as InkTool;
  const [x, y] = norm(e, rect);
  const stroke: Stroke = {
    id: newId(),
    tool,
    color: tool === 'highlighter' ? settings.hlColors[settings.hlIdx] : settings.penColors[settings.penIdx],
    size: tool === 'highlighter' ? HL_SIZES[settings.hlSize] : PEN_SIZES[settings.penSize],
    pr: e.pointerType === 'pen' ? 1 : 0,
    points: [[r5(x), r5(y), e.pointerType === 'pen' ? e.pressure || 0.5 : 0.5]],
    t: Date.now(),
  };
  const liveEl = svgEl('path', { fill: stroke.color });
  (tool === 'highlighter' ? pv.hlG : pv.penG).append(liveEl);
  const g: InkGesture = {
    kind: 'ink', pointerId: e.pointerId, pv, rect, stroke, liveEl,
    downX: e.clientX, downY: e.clientY, moved: false, line: false, holdTimer: 0, endTimer: 0,
    anchorX: e.clientX, anchorY: e.clientY, lastPt: [x, y], samples: 0, started: performance.now(),
  };
  g.holdTimer = window.setTimeout(() => {
    if (active !== g || g.moved) return;
    g.line = true;
    g.stroke.points = [g.stroke.points[0]];
    statusPos.textContent = '직선 모드: 펜을 떼지 말고 끝점으로 움직이세요';
    drawLive(g);
  }, HOLD_MS);
  active = g;
  drawLive(g);
}

/** Pencil rested at the end of a nearly straight stroke: snap it to a line it can keep adjusting. */
function endHold(g: InkGesture) {
  if (active !== g || g.line) return;
  if (!nearlyStraight(g.stroke.points, g.pv.hPt / g.pv.wPt)) return;
  g.line = true;
  g.stroke.points = linePoints(g.stroke.points[0], g.lastPt, g.pv.hPt / g.pv.wPt);
  statusPos.textContent = '직선으로 바꿨어요 · 움직이면 끝점이 따라와요';
  drawLive(g);
}

function drawLive(g: InkGesture, predicted?: number[][]) {
  g.liveEl.setAttribute('d', strokeD(g.stroke, g.pv.H, predicted ?? [], false));
}

function moveInk(g: InkGesture, e: PointerEvent) {
  const evs = eventsOf(e);
  g.samples += evs.length;
  if (!g.moved && Math.hypot(e.clientX - g.downX, e.clientY - g.downY) > HOLD_SLOP) {
    g.moved = true;
    if (!g.line) clearTimeout(g.holdTimer);
  }
  g.lastPt = norm(e, g.rect);
  if (g.line) {
    g.stroke.points = linePoints(g.stroke.points[0], g.lastPt, g.pv.hPt / g.pv.wPt);
    drawLive(g);
    return;
  }
  // Restart the end-hold clock whenever the pencil really moves (jitter doesn't count).
  if (g.moved && Math.hypot(e.clientX - g.anchorX, e.clientY - g.anchorY) > HOLD_SLOP) {
    g.anchorX = e.clientX;
    g.anchorY = e.clientY;
    clearTimeout(g.endTimer);
    g.endTimer = window.setTimeout(() => endHold(g), END_HOLD_MS);
  }
  for (const ev of evs) {
    const [x, y] = norm(ev, g.rect);
    g.stroke.points.push([r5(x), r5(y), ev.pointerType === 'pen' ? Math.round((ev.pressure || 0.5) * 1000) / 1000 : 0.5]);
  }
  const predicted = e.getPredictedEvents?.().map((ev) => {
    const [x, y] = norm(ev, g.rect);
    return [x, y, ev.pressure || 0.5];
  });
  drawLive(g, predicted);
}

function endInk(g: InkGesture, e: PointerEvent) {
  clearTimeout(g.holdTimer);
  clearTimeout(g.endTimer);
  g.liveEl.remove();
  const secs = (performance.now() - g.started) / 1000;
  if (secs > 0.15 && e.pointerType === 'pen' && !g.line) statusRate.textContent = `펜 입력 ${Math.round(g.samples / secs)}회/초`;
  if (e.type === 'pointercancel' && g.stroke.points.length < 3) return;
  const s = g.stroke;
  if (g.line) s.points = s.points.map((p) => [r5(p[0]), r5(p[1]), p[2]]);
  const before = snap(g.pv);
  g.pv.strokes.push(s);
  addInk(g.pv, s);
  commit([{ page: g.pv.index, before, after: snap(g.pv) }]);
  const [bx, by, bw, bh] = strokeBounds(s);
  statusPos.textContent =
    `${g.pv.index + 1}쪽 · x ${Math.round(bx * 100)}% y ${Math.round(by * 100)}% · ` +
    `${Math.round(bw * 100)}×${Math.round(bh * 100)}% · 이 쪽 획 ${g.pv.strokes.length}개${g.line ? ' · 직선' : ''}`;
}

function startErase(e: PointerEvent, pv: PageView) {
  const rect = pv.el.getBoundingClientRect();
  const r = ERASER_SIZES[settings.eraserSize];
  const cursor = svgEl('circle', { r: String(r * UNITS), class: 'eraser-cursor' });
  pv.uiG.append(cursor);
  const g: EraseGesture = { kind: 'erase', pointerId: e.pointerId, pv, rect, before: snap(pv), last: norm(e, rect), cursor };
  active = g;
  eraseAt(g, g.last);
}

function eraseAt(g: EraseGesture, [x, y]: number[]) {
  const pv = g.pv;
  const r = ERASER_SIZES[settings.eraserSize];
  const aspect = pv.hPt / pv.wPt;
  g.cursor.setAttribute('cx', String(x * UNITS));
  g.cursor.setAttribute('cy', String(y * pv.H));
  if (settings.eraserMode === 'stroke') {
    for (let i = pv.strokes.length - 1; i >= 0; i--) {
      const s = pv.strokes[i];
      if (hitStroke(s, x, y, r, aspect)) {
        pv.strokes.splice(i, 1);
        removeInk(pv, s);
      }
    }
    return;
  }
  for (let i = pv.strokes.length - 1; i >= 0; i--) {
    const s = pv.strokes[i];
    const pieces = eraseFromStroke(s, x, y, r, aspect);
    if (!pieces) continue;
    pv.strokes.splice(i, 1, ...pieces);
    removeInk(pv, s);
    for (const p of pieces) addInk(pv, p);
  }
}

function moveErase(g: EraseGesture, e: PointerEvent) {
  const r = ERASER_SIZES[settings.eraserSize];
  const aspect = g.pv.hPt / g.pv.wPt;
  for (const ev of eventsOf(e)) {
    const p = norm(ev, g.rect);
    // Fill the gap between samples so a fast swipe doesn't skip over thin lines.
    const dist = Math.hypot(p[0] - g.last[0], (p[1] - g.last[1]) * aspect);
    const n = Math.max(1, Math.ceil(dist / (r * 0.6)));
    for (let k = 1; k <= n; k++) {
      eraseAt(g, [g.last[0] + ((p[0] - g.last[0]) * k) / n, g.last[1] + ((p[1] - g.last[1]) * k) / n]);
    }
    g.last = p;
  }
}

function endErase(g: EraseGesture) {
  g.cursor.remove();
  commit([{ page: g.pv.index, before: g.before, after: snap(g.pv) }]);
}

// ---------- lasso selection ----------
interface Selection {
  pv: PageView;
  ids: Set<string>;
  box: HTMLDivElement;
}
let selection: Selection | null = null;

/** What "복사" remembers: strokes and/or images, positioned on the page they came from. */
interface Clip {
  strokes: Stroke[];
  images: ImageItem[];
  aspect: number; // height / width of the source page
}
/**
 * The copy is a short-lived scratch: it can be pasted for CLIP_TTL after the last copy or
 * paste, then it is forgotten so ordinary taps while studying don't keep offering "붙여넣기".
 */
const CLIP_TTL = 60_000;
let clip: Clip | null = null;
let clipAt = 0;
function setClipboard(c: Clip) {
  clip = c;
  clipAt = Date.now();
}
function liveClip(): Clip | null {
  if (clip && Date.now() - clipAt > CLIP_TTL) clip = null;
  return clip;
}

const selectedStrokes = () => (selection ? selection.pv.strokes.filter((s) => selection!.ids.has(s.id)) : []);
const selectedImages = () => (selection ? selection.pv.images.filter((im) => selection!.ids.has(im.id)) : []);

function startLasso(e: PointerEvent, pv: PageView) {
  clearSelection();
  const rect = pv.el.getBoundingClientRect();
  const path = svgEl('path', { class: 'lasso-path' });
  pv.uiG.append(path);
  active = { kind: 'lasso', pointerId: e.pointerId, pv, rect, poly: [norm(e, rect)], path };
}

function moveLasso(g: LassoGesture, e: PointerEvent) {
  for (const ev of eventsOf(e)) g.poly.push(norm(ev, g.rect));
  g.path.setAttribute('d', 'M' + g.poly.map(([x, y]) => `${(x * UNITS).toFixed(1)},${(y * g.pv.H).toFixed(1)}`).join('L'));
}

function endLasso(g: LassoGesture) {
  g.path.remove();
  const xs = g.poly.map((p) => p[0]);
  const ys = g.poly.map((p) => p[1]);
  if (Math.max(...xs) - Math.min(...xs) < 0.01 && Math.max(...ys) - Math.min(...ys) < 0.01) {
    if (!downHadUi) tapAt(g.pv, g.poly[0]); // a tap with the lasso: offer to paste here
    return;
  }
  const ids = new Set([
    ...g.pv.strokes.filter((s) => strokeInLasso(s, g.poly)).map((s) => s.id),
    ...g.pv.images.filter((im) => imageInLasso(im, g.poly)).map((im) => im.id),
  ]);
  if (ids.size) showSelection(g.pv, ids);
  else statusPos.textContent = '선택된 필기가 없어요';
}

function showSelection(pv: PageView, ids: Set<string>) {
  clearSelection();
  const strokes = pv.strokes.filter((s) => ids.has(s.id));
  const images = pv.images.filter((im) => ids.has(im.id));
  if (!strokes.length && !images.length) return;
  const [x, y, w, h] = inkBounds(strokes, pv.hPt / pv.wPt, images);
  const pad = 0.006;
  const box = document.createElement('div');
  box.className = 'sel-box';
  Object.assign(box.style, {
    left: `${(x - pad) * 100}%`,
    top: `${(y - pad * (pv.wPt / pv.hPt)) * 100}%`,
    width: `${(w + pad * 2) * 100}%`,
    height: `${(h + pad * 2 * (pv.wPt / pv.hPt)) * 100}%`,
  });
  const handle = document.createElement('div');
  handle.className = 'sel-handle';
  const menu = document.createElement('div');
  menu.className = 'sel-menu' + (y < 0.12 ? ' below' : '');
  const btn = (label: string, icon: string, fn: (b: HTMLButtonElement) => void) => {
    const b = document.createElement('button');
    b.innerHTML = `${icon}<span>${label}</span>`;
    b.onclick = (ev) => {
      ev.stopPropagation();
      fn(b);
    };
    menu.append(b);
  };
  btn('복사', icons.copy, () => copySelection());
  btn('잘라내기', icons.cut, () => {
    copySelection();
    deleteSelection();
  });
  btn('삭제', icons.trash, () => deleteSelection());
  if (strokes.length) {
    btn('색', `<i class="dot" style="--c:${strokes[0].color}"></i>`, (b) =>
      openPalette(b, strokes.every((s) => s.tool === 'highlighter') ? HL_PRESETS : PEN_PRESETS, strokes[0].color, recolorSelection, '선택한 필기 색'),
    );
  }
  box.append(handle, menu);
  pv.el.append(box);
  selection = { pv, ids, box };
  statusPos.textContent = `${strokes.length + images.length}개 선택됨 · 끌어서 이동, 모서리로 크기 조절`;
}

function clearSelection() {
  if (!selection) return;
  selection.box.remove();
  for (const id of selection.ids) selection.pv.els.get(id)?.style.removeProperty('visibility');
  selection = null;
  closePalette();
}

function copySelection() {
  if (!selection) return;
  const pv = selection.pv;
  setClipboard({ strokes: selectedStrokes(), images: selectedImages(), aspect: pv.hPt / pv.wPt });
  statusPos.textContent = '복사했어요 · 1분 안에 붙여넣을 곳을 손가락으로 톡 치세요';
}

function deleteSelection() {
  if (!selection) return;
  const pv = selection.pv;
  const before = snap(pv);
  const ids = selection.ids;
  clearSelection();
  pv.strokes = pv.strokes.filter((s) => !ids.has(s.id));
  pv.images = pv.images.filter((im) => !ids.has(im.id));
  buildInk(pv);
  commit([{ page: pv.index, before, after: snap(pv) }]);
}

function recolorSelection(color: string) {
  if (!selection) return;
  const pv = selection.pv;
  const ids = selection.ids;
  const before = snap(pv);
  pv.strokes = pv.strokes.map((s) => (ids.has(s.id) ? { ...s, color } : s));
  buildInk(pv);
  commit([{ page: pv.index, before, after: snap(pv) }]);
  showSelection(pv, ids);
}

/** Page whose area is nearest the middle of the screen (keyboard paste target). */
function centerPage(): PageView | undefined {
  const sr = scroller.getBoundingClientRect();
  const cy = sr.top + sr.height / 2;
  let best: PageView | undefined;
  let bestD = Infinity;
  for (const pv of pages) {
    if (!pv.visible) continue;
    const r = pv.el.getBoundingClientRect();
    const d = cy < r.top ? r.top - cy : cy > r.bottom ? cy - r.bottom : 0;
    if (d < bestD) {
      bestD = d;
      best = pv;
    }
  }
  return best;
}

/** Paste the clipboard centred on (tx, ty) of a page, keeping its shape on any page size. */
function pasteAt(pv: PageView, tx: number, ty: number) {
  const clipboard = liveClip();
  if (!clipboard) return;
  clipAt = Date.now(); // pasting keeps it alive for another round
  const a0 = clipboard.aspect;
  const a1 = pv.hPt / pv.wPt;
  const [bx, by, bw, bh] = inkBounds(clipboard.strokes, a0, clipboard.images);
  // Work in page widths (y × aspect) so nothing gets stretched.
  const dX = tx - (bx + bw / 2);
  const dY = ty * a1 - (by + bh / 2) * a0;
  const mx = (x: number) => x + dX;
  const my = (y: number) => (y * a0 + dY) / a1;
  const strokes = clipboard.strokes.map((s) => mapStroke(s, (x, y) => [mx(x), my(y)], 1, false));
  const images = clipboard.images.map((im) => ({ ...im, id: newId(), x: mx(im.x), y: my(im.y), h: (im.h * a0) / a1, t: Date.now() }));
  const before = snap(pv);
  pv.strokes.push(...strokes);
  pv.images.push(...images);
  if (pv.built) {
    images.forEach((im) => addImage(pv, im));
    strokes.forEach((s) => addInk(pv, s));
  }
  commit([{ page: pv.index, before, after: snap(pv) }]);
  showSelection(pv, new Set([...strokes.map((s) => s.id), ...images.map((im) => im.id)]));
}

function pasteCenter() {
  const pv = centerPage();
  if (!pv) return;
  const r = pv.el.getBoundingClientRect();
  const sr = scroller.getBoundingClientRect();
  pasteAt(pv, clamp01((sr.left + sr.width / 2 - r.left) / r.width), clamp01((sr.top + sr.height / 2 - r.top) / r.height));
}

// ---------- tap to paste ----------
let pasteMenu: HTMLDivElement | null = null;

function hidePasteMenu() {
  pasteMenu?.remove();
  pasteMenu = null;
}

function showPasteMenu(pv: PageView, nx: number, ny: number, clientX: number, clientY: number) {
  hidePasteMenu();
  if (!liveClip()) return;
  const m = document.createElement('div');
  m.className = 'paste-menu';
  const b = document.createElement('button');
  b.innerHTML = `${icons.paste}<span>붙여넣기</span>`;
  b.onclick = (ev) => {
    ev.stopPropagation();
    hidePasteMenu();
    pasteAt(pv, nx, ny);
  };
  m.append(b);
  document.body.append(m);
  const left = Math.min(Math.max(8, clientX - m.offsetWidth / 2), window.innerWidth - m.offsetWidth - 8);
  let top = clientY - m.offsetHeight - 16; // above the finger so it isn't hidden
  if (top < 8) top = clientY + 16;
  m.style.left = `${left}px`;
  m.style.top = `${top}px`;
  pasteMenu = m;
}

/** A tap on a page (finger, or pencil with the lasso): offer the paste menu right there. */
function tapAt(pv: PageView, [nx, ny]: number[]) {
  if (!liveClip()) {
    clearSelection();
    return;
  }
  const r = pv.el.getBoundingClientRect();
  showPasteMenu(pv, nx, ny, r.left + nx * r.width, r.top + ny * r.height);
}

// ---------- rectangle capture: area of PDF + ink → image ----------
interface Capture {
  pv: PageView;
  box: HTMLDivElement;
  blob: Promise<Blob>;
  ready: Blob | null;
}
let captureBox: Capture | null = null;

const clamp01 = (n: number) => Math.min(1, Math.max(0, n));

function startRect(e: PointerEvent, pv: PageView) {
  const rect = pv.el.getBoundingClientRect();
  const p = norm(e, rect);
  const el = svgEl('rect', { class: 'lasso-path' });
  pv.uiG.append(el);
  active = { kind: 'rect', pointerId: e.pointerId, pv, rect, start: p, end: p, el };
}

function rectOf(g: RectGesture): [number, number, number, number] {
  const x0 = clamp01(Math.min(g.start[0], g.end[0]));
  const y0 = clamp01(Math.min(g.start[1], g.end[1]));
  const x1 = clamp01(Math.max(g.start[0], g.end[0]));
  const y1 = clamp01(Math.max(g.start[1], g.end[1]));
  return [x0, y0, x1 - x0, y1 - y0];
}

function moveRect(g: RectGesture, e: PointerEvent) {
  g.end = norm(e, g.rect);
  const [x, y, w, h] = rectOf(g);
  g.el.setAttribute('x', String(x * UNITS));
  g.el.setAttribute('y', String(y * g.pv.H));
  g.el.setAttribute('width', String(w * UNITS));
  g.el.setAttribute('height', String(h * g.pv.H));
}

function endRect(g: RectGesture) {
  g.el.remove();
  const r = rectOf(g);
  if (r[2] < 0.01 && r[3] < 0.01) {
    if (!downHadUi) tapAt(g.pv, g.start);
    return;
  }
  if (r[2] < 0.01 || r[3] < 0.01) return;
  showCapture(g.pv, r);
}

/** Render a region of a page (PDF + ink) to a PNG, about 2200px on its longest side. */
async function renderRegion(pv: PageView, [x, y, w, h]: number[]): Promise<Blob> {
  const page = await getPage(pv.index);
  const scale = Math.min(6, Math.max(1, 2200 / Math.max(w * pv.wPt, h * pv.hPt))); // px per pt
  const W = Math.max(1, Math.round(w * pv.wPt * scale));
  const Hpx = Math.max(1, Math.round(h * pv.hPt * scale));
  const ox = x * pv.wPt * scale;
  const oy = y * pv.hPt * scale;
  const canvas = document.createElement('canvas');
  canvas.width = W;
  canvas.height = Hpx;
  await page.render({ canvas, viewport: page.getViewport({ scale }), transform: [1, 0, 0, 1, -ox, -oy], background: '#ffffff' }).promise;
  const ctx = canvas.getContext('2d')!;
  for (const im of pv.images) {
    const b = await imageBlob(im.blob);
    if (!b) continue;
    const bmp = await createImageBitmap(b);
    ctx.drawImage(bmp, im.x * pv.wPt * scale - ox, im.y * pv.hPt * scale - oy, im.w * pv.wPt * scale, im.h * pv.hPt * scale);
    bmp.close();
  }
  const f = (pv.wPt * scale) / UNITS; // px per ink unit
  const paint = (c: CanvasRenderingContext2D, tool: (s: Stroke) => boolean) => {
    c.setTransform(f, 0, 0, f, -ox, -oy);
    for (const s of pv.strokes) {
      if (!tool(s)) continue;
      c.fillStyle = s.color;
      c.fill(new Path2D(strokeD(s, pv.H)));
    }
    c.setTransform(1, 0, 0, 1, 0, 0);
  };
  // Highlighter on its own layer so overlaps don't darken, exactly like on screen.
  const hl = document.createElement('canvas');
  hl.width = W;
  hl.height = Hpx;
  paint(hl.getContext('2d')!, (s) => s.tool === 'highlighter');
  ctx.globalAlpha = HIGHLIGHT_ALPHA;
  ctx.drawImage(hl, 0, 0);
  ctx.globalAlpha = 1;
  hl.width = hl.height = 0;
  paint(ctx, (s) => s.tool !== 'highlighter');
  const blob = await new Promise<Blob>((res, rej) => canvas.toBlob((b) => (b ? res(b) : rej(new Error('이미지 생성 실패'))), 'image/png'));
  canvas.width = canvas.height = 0;
  return blob;
}

function captureName(pv: PageView) {
  const t = new Date();
  const stamp = `${t.getMonth() + 1}${String(t.getDate()).padStart(2, '0')}_${String(t.getHours()).padStart(2, '0')}${String(t.getMinutes()).padStart(2, '0')}${String(t.getSeconds()).padStart(2, '0')}`;
  return `${docName || 'notes'}_${pv.index + 1}쪽_${stamp}.png`;
}

function showCapture(pv: PageView, [x, y, w, h]: number[]) {
  clearCapture();
  const box = document.createElement('div');
  box.className = 'cap-box';
  Object.assign(box.style, { left: `${x * 100}%`, top: `${y * 100}%`, width: `${w * 100}%`, height: `${h * 100}%` });
  const menu = document.createElement('div');
  menu.className = 'sel-menu' + (y < 0.12 ? ' below' : '');
  const cap: Capture = { pv, box, blob: renderRegion(pv, [x, y, w, h]), ready: null };
  cap.blob.then((b) => (cap.ready = b)).catch(() => {});
  const btn = (label: string, icon: string, fn: () => void) => {
    const b = document.createElement('button');
    b.innerHTML = `${icon}<span>${label}</span>`;
    b.onclick = (ev) => {
      ev.stopPropagation();
      fn();
    };
    menu.append(b);
  };
  btn('복사', icons.copy, async () => {
    // System clipboard first, while the tap still counts as the user's gesture (other apps).
    let system = false;
    try {
      await navigator.clipboard.write([new ClipboardItem({ 'image/png': cap.blob })]);
      system = true;
    } catch {
      /* not allowed here: the in-app clipboard below still works */
    }
    try {
      const key = await putImage(await cap.blob);
      setClipboard({ strokes: [], images: [{ id: newId(), blob: key, x, y, w, h, t: Date.now() }], aspect: pv.hPt / pv.wPt });
      statusPos.textContent = '복사했어요 · 1분 안에 붙여넣을 곳을 손가락으로 톡 치세요' + (system ? ' (다른 앱에도 붙여넣기 가능)' : '');
      clearCapture();
    } catch (err) {
      statusPos.textContent = '복사 실패: ' + (err as Error).message;
    }
  });
  btn('공유·저장', icons.export, async () => {
    const blob = cap.ready ?? (await cap.blob);
    const file = new File([blob], captureName(pv), { type: 'image/png' });
    try {
      if (navigator.canShare?.({ files: [file] })) {
        await navigator.share({ files: [file] });
        clearCapture();
        return;
      }
    } catch (err) {
      if ((err as Error).name === 'AbortError') return;
    }
    const url = URL.createObjectURL(file);
    const a = document.createElement('a');
    a.href = url;
    a.download = file.name;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
    statusPos.textContent = `${file.name} 저장`;
    clearCapture();
  });
  btn('닫기', '', () => clearCapture());
  box.append(menu);
  pv.el.append(box);
  captureBox = cap;
  statusPos.textContent = `${pv.index + 1}쪽 영역 선택 · 복사하면 문서 안이나 다른 앱에 붙여넣을 수 있어요`;
}

function clearCapture() {
  captureBox?.box.remove();
  captureBox = null;
}

function startDrag(e: PointerEvent, mode: 'move' | 'scale') {
  if (!selection) return;
  const pv = selection.pv;
  const pr = pv.el.getBoundingClientRect();
  const br = selection.box.getBoundingClientRect();
  // Float a copy of the selection above everything so it can travel to another page.
  const overlay = svgEl('svg', { class: 'drag-overlay', viewBox: `0 0 ${UNITS} ${pv.H}`, preserveAspectRatio: 'none' });
  Object.assign(overlay.style, { left: `${pr.left}px`, top: `${pr.top}px`, width: `${pr.width}px`, height: `${pr.height}px` });
  overlay.style.transformOrigin = `${br.left - pr.left}px ${br.top - pr.top}px`;
  const img = svgEl('g');
  const hl = svgEl('g', { opacity: String(HIGHLIGHT_ALPHA) });
  const pen = svgEl('g');
  overlay.append(img, hl, pen);
  for (const im of selectedImages()) {
    img.append(imageEl(pv, im));
    pv.els.get(im.id)?.style.setProperty('visibility', 'hidden');
  }
  for (const s of selectedStrokes()) {
    (s.tool === 'highlighter' ? hl : pen).append(pathFor(pv, s));
    pv.els.get(s.id)?.style.setProperty('visibility', 'hidden');
  }
  // Dashed outline travels with the selection.
  const outline = svgEl('rect', {
    class: 'drag-outline',
    x: String(((br.left - pr.left) / pr.width) * UNITS),
    y: String(((br.top - pr.top) / pr.height) * pv.H),
    width: String((br.width / pr.width) * UNITS),
    height: String((br.height / pr.height) * pv.H),
  });
  overlay.append(outline);
  document.body.append(overlay);
  selection.box.style.visibility = 'hidden';
  active = {
    kind: 'drag', pointerId: e.pointerId, mode, startX: e.clientX, startY: e.clientY, dx: 0, dy: 0, k: 1,
    overlay, originX: br.left, originY: br.top,
  };
}

function moveDrag(g: DragGesture, e: PointerEvent) {
  if (g.mode === 'move') {
    g.dx = e.clientX - g.startX;
    g.dy = e.clientY - g.startY;
  } else {
    const start = g.startX - g.originX + (g.startY - g.originY);
    const now = e.clientX - g.originX + (e.clientY - g.originY);
    g.k = Math.min(5, Math.max(0.2, start > 0 ? now / start : 1));
  }
  g.overlay.style.transform = `translate(${g.dx}px, ${g.dy}px) scale(${g.k})`;
}

function endDrag(g: DragGesture) {
  g.overlay.remove();
  if (!selection) return;
  const src = selection.pv;
  const ids = selection.ids;
  const strokes = selectedStrokes();
  const images = selectedImages();
  const sr = src.el.getBoundingClientRect();
  const br = selection.box.getBoundingClientRect();
  // Where does the middle of the moved selection land?
  const cx = g.originX + g.dx + (br.width * g.k) / 2;
  const cy = g.originY + g.dy + (br.height * g.k) / 2;
  const dst = pages.find((p) => {
    if (!p.visible) return false;
    const r = p.el.getBoundingClientRect();
    return cx >= r.left && cx <= r.right && cy >= r.top && cy <= r.bottom;
  }) ?? src;
  const dr = dst.el.getBoundingClientRect();
  const mapXY = (x: number, y: number): [number, number] => {
    const vx = g.originX + (sr.left + x * sr.width - g.originX) * g.k + g.dx;
    const vy = g.originY + (sr.top + y * sr.height - g.originY) * g.k + g.dy;
    return [(vx - dr.left) / dr.width, (vy - dr.top) / dr.height];
  };
  const moved = strokes.map((s) => mapStroke(s, mapXY, g.k));
  const movedImages = images.map((im) => {
    const [x, y] = mapXY(im.x, im.y);
    return { ...im, x, y, w: (im.w * g.k * sr.width) / dr.width, h: (im.h * g.k * sr.height) / dr.height };
  });
  const changes: Op['changes'] = [];
  const srcBefore = snap(src);
  const dstBefore = snap(dst);
  clearSelection();
  if (g.dx === 0 && g.dy === 0 && g.k === 1) {
    showSelection(src, ids);
    return;
  }
  src.strokes = src.strokes.filter((s) => !ids.has(s.id));
  src.images = src.images.filter((im) => !ids.has(im.id));
  dst.strokes = dst.strokes.concat(moved);
  dst.images = dst.images.concat(movedImages);
  changes.push({ page: src.index, before: srcBefore, after: snap(src) });
  if (dst !== src) changes.push({ page: dst.index, before: dstBefore, after: snap(dst) });
  buildInk(src);
  if (dst !== src) buildInk(dst);
  commit(changes);
  showSelection(dst, ids);
}

// ---------- pointer routing ----------
function capture(id: number) {
  try {
    scroller.setPointerCapture(id);
  } catch {
    /* pointer already gone */
  }
}
// A quick finger tap (no scroll) on a page opens the paste menu there.
// A tap while a popup is up (selection menu, capture box, paste menu) only closes it.
let tap: { id: number; x: number; y: number; t: number; hadUi: boolean } | null = null;
let downHadUi = false;

function onPointerDown(e: PointerEvent) {
  downHadUi = !!(selection || captureBox || pasteMenu);
  hidePasteMenu();
  if (active) return;
  const target = e.target as Element;
  if (target.closest('.sel-menu')) return; // menu buttons handle their own taps
  const onHandle = target.closest('.sel-handle');
  const onBox = target.closest('.sel-box');
  // The selection can be dragged with a finger too, even when finger writing is off.
  if (selection && (onHandle || onBox) && (canDraw(e) || e.pointerType === 'touch')) {
    e.preventDefault();
    capture(e.pointerId);
    startDrag(e, onHandle ? 'scale' : 'move');
    return;
  }
  if (e.pointerType === 'touch' && !canDraw(e)) {
    tap = { id: e.pointerId, x: e.clientX, y: e.clientY, t: performance.now(), hadUi: downHadUi };
    return;
  }
  if (!canDraw(e)) return;
  const pv = pageAt(target);
  if (!pv) {
    clearSelection();
    return;
  }
  e.preventDefault();
  capture(e.pointerId);
  closePalette();
  clearCapture();
  if (settings.tool === 'lasso' && settings.lassoMode === 'rect') {
    clearSelection();
    startRect(e, pv);
  } else if (settings.tool === 'lasso') startLasso(e, pv);
  else if (settings.tool === 'eraser') startErase(e, pv);
  else {
    clearSelection();
    startInk(e, pv);
  }
}

function onPointerMove(e: PointerEvent) {
  if (!active || e.pointerId !== active.pointerId) return;
  e.preventDefault();
  if (active.kind === 'ink') moveInk(active, e);
  else if (active.kind === 'erase') moveErase(active, e);
  else if (active.kind === 'lasso') moveLasso(active, e);
  else if (active.kind === 'rect') moveRect(active, e);
  else moveDrag(active, e);
}

function onPointerUp(e: PointerEvent) {
  if (tap && e.pointerId === tap.id) {
    const t = tap;
    tap = null;
    const quick = e.type === 'pointerup' && performance.now() - t.t < 400 && Math.hypot(e.clientX - t.x, e.clientY - t.y) < 10;
    if (!quick) return;
    if (t.hadUi) {
      clearSelection();
      clearCapture();
      return;
    }
    const pv = pageAt(document.elementFromPoint(e.clientX, e.clientY));
    if (pv) tapAt(pv, norm(e, pv.el.getBoundingClientRect()));
    return;
  }
  if (!active || e.pointerId !== active.pointerId) return;
  const g = active;
  active = null;
  if (g.kind === 'ink') endInk(g, e);
  else if (g.kind === 'erase') endErase(g);
  else if (g.kind === 'lasso') endLasso(g);
  else if (g.kind === 'rect') endRect(g);
  else endDrag(g);
}

scroller.addEventListener('pointerdown', onPointerDown);
scroller.addEventListener('pointermove', onPointerMove);
scroller.addEventListener('pointerup', onPointerUp);
scroller.addEventListener('pointercancel', onPointerUp);

// iPad: the Pencil must never scroll the page, and a resting palm must not scroll mid-stroke.
// Fingers keep native scrolling unless "finger writing" is on.
const blockTouch = (e: TouchEvent) => {
  const stylus = Array.from(e.touches).some((t) => (t as Touch & { touchType?: string }).touchType === 'stylus');
  if (stylus || active || (settings.finger && e.touches.length === 1)) e.preventDefault();
};
scroller.addEventListener('touchstart', blockTouch, { passive: false });
scroller.addEventListener('touchmove', blockTouch, { passive: false });
// Laptop: right-click on a page offers the paste menu too.
document.addEventListener('contextmenu', (e) => {
  e.preventDefault();
  const pv = pageAt(e.target);
  if (pv) tapAt(pv, norm(e, pv.el.getBoundingClientRect()));
});
scroller.addEventListener('scroll', hidePasteMenu, { passive: true });

// ---------- zoom ----------
const clampZoom = (z: number) => Math.min(4, Math.max(0.5, z));

/** Zoom keeping the content under (fx, fy) — viewport coords inside the scroller — in place. */
function zoomAt(newZoom: number, fx: number, fy: number) {
  newZoom = clampZoom(newZoom);
  const k = newZoom / zoom;
  if (Math.abs(k - 1) < 0.001) return;
  const ox = scroller.scrollLeft + fx;
  const oy = scroller.scrollTop + fy;
  zoom = newZoom;
  layoutPages();
  scroller.scrollLeft = ox * k - fx;
  scroller.scrollTop = oy * k - fy;
  for (const pv of pages) dropDetail(pv);
  scheduleRerender();
}
const zoomCenter = (z: number) => zoomAt(z, scroller.clientWidth / 2, scroller.clientHeight / 2);

// Safari (iPad/iPhone) pinch: preview with a CSS transform, re-render when the fingers lift.
type GestureEvt = Event & { scale: number; clientX: number; clientY: number };
let gesture: { fx: number; fy: number } | null = null;
scroller.addEventListener('gesturestart', (ev) => {
  const e = ev as GestureEvt;
  e.preventDefault();
  if (active) return;
  const r = scroller.getBoundingClientRect();
  gesture = { fx: e.clientX - r.left, fy: e.clientY - r.top };
  pagesEl.style.transformOrigin = `${scroller.scrollLeft + gesture.fx}px ${scroller.scrollTop + gesture.fy}px`;
});
scroller.addEventListener('gesturechange', (ev) => {
  const e = ev as GestureEvt;
  e.preventDefault();
  if (!gesture) return;
  pagesEl.style.transform = `scale(${clampZoom(zoom * e.scale) / zoom})`;
});
scroller.addEventListener('gestureend', (ev) => {
  const e = ev as GestureEvt;
  e.preventDefault();
  if (!gesture) return;
  pagesEl.style.transform = '';
  zoomAt(zoom * e.scale, gesture.fx, gesture.fy);
  gesture = null;
});
// Laptop: ctrl + wheel / trackpad pinch.
scroller.addEventListener(
  'wheel',
  (e) => {
    if (!e.ctrlKey) return;
    e.preventDefault();
    const r = scroller.getBoundingClientRect();
    zoomAt(zoom * Math.exp(-e.deltaY * 0.01), e.clientX - r.left, e.clientY - r.top);
  },
  { passive: false },
);

// ---------- toolbar ----------
const TOOL_NAMES: Record<Tool, string> = { pen: '잉크펜 (필압)', ballpoint: '볼펜 (일정한 굵기)', highlighter: '형광펜', eraser: '지우개', lasso: '올가미' };

function sizeButtons(sizes: number, current: number, onPick: (i: number) => void, labels = ['가늘게', '보통', '굵게']) {
  const wrap = document.createElement('div');
  wrap.className = 'sizes';
  for (let i = 0; i < sizes; i++) {
    const b = document.createElement('button');
    b.className = 'size' + (current === i ? ' on' : '');
    b.innerHTML = `<span style="width:${4 + i * 4}px;height:${4 + i * 4}px"></span>`;
    b.title = labels[i];
    b.onclick = () => onPick(i);
    wrap.append(b);
  }
  return wrap;
}

function renderToolbar() {
  document.querySelectorAll<HTMLButtonElement>('#tools .tool').forEach((b) => {
    const t = b.dataset.tool as Tool;
    b.innerHTML = icons[t];
    b.title = TOOL_NAMES[t];
    b.classList.toggle('on', t === settings.tool);
  });
  const ctx = $('tool-options');
  ctx.replaceChildren();
  const tool = settings.tool;
  if (tool === 'pen' || tool === 'ballpoint' || tool === 'highlighter') {
    const isHl = tool === 'highlighter';
    const colors = isHl ? settings.hlColors : settings.penColors;
    const idx = isHl ? settings.hlIdx : settings.penIdx;
    const sw = document.createElement('div');
    sw.className = 'swatches';
    colors.forEach((c, i) => {
      const b = document.createElement('button');
      b.className = 'swatch' + (i === idx ? ' on' : '');
      b.style.setProperty('--c', c);
      b.title = i === idx ? '한 번 더 누르면 색 바꾸기' : c;
      b.onclick = () => {
        if (i !== idx) {
          if (isHl) settings.hlIdx = i;
          else settings.penIdx = i;
          saveSettings();
          renderToolbar();
          return;
        }
        openPalette(b, isHl ? HL_PRESETS : PEN_PRESETS, c, (picked) => {
          colors[i] = picked;
          saveSettings();
          renderToolbar();
        });
      };
      sw.append(b);
    });
    ctx.append(sw, sep());
    ctx.append(
      sizeButtons(3, isHl ? settings.hlSize : settings.penSize, (i) => {
        if (isHl) settings.hlSize = i;
        else settings.penSize = i;
        saveSettings();
        renderToolbar();
      }),
    );
  } else if (tool === 'eraser') {
    const seg = document.createElement('div');
    seg.className = 'seg small';
    for (const [mode, label] of [['stroke', '획 지우개'], ['partial', '부분 지우개']] as const) {
      const b = document.createElement('button');
      b.className = 'seg-btn' + (settings.eraserMode === mode ? ' on' : '');
      b.textContent = label;
      b.onclick = () => {
        settings.eraserMode = mode;
        saveSettings();
        renderToolbar();
      };
      seg.append(b);
    }
    ctx.append(seg, sep());
    ctx.append(
      sizeButtons(3, settings.eraserSize, (i) => {
        settings.eraserSize = i;
        saveSettings();
        renderToolbar();
      }, ['작게', '보통', '크게']),
    );
  } else {
    const seg = document.createElement('div');
    seg.className = 'seg small';
    for (const [mode, label] of [['free', '자유형'], ['rect', '사각 캡처']] as const) {
      const b = document.createElement('button');
      b.className = 'seg-btn' + (settings.lassoMode === mode ? ' on' : '');
      b.textContent = label;
      b.onclick = () => {
        settings.lassoMode = mode;
        clearSelection();
        clearCapture();
        saveSettings();
        renderToolbar();
      };
      seg.append(b);
    }
    const hint = document.createElement('span');
    hint.className = 'hint';
    hint.textContent = settings.lassoMode === 'rect' ? '드래그해서 영역을 이미지로' : '필기를 둘러서 선택';
    ctx.append(seg, hint);
  }
}

function sep() {
  const d = document.createElement('div');
  d.className = 'sep';
  return d;
}

$('tools').addEventListener('click', (e) => {
  const b = (e.target as Element).closest<HTMLButtonElement>('.tool');
  if (!b) return;
  settings.tool = b.dataset.tool as Tool;
  if (settings.tool !== 'lasso') clearSelection();
  clearCapture();
  hidePasteMenu();
  closePalette();
  saveSettings();
  renderToolbar();
});
$('btn-undo').innerHTML = icons.undo;
$('btn-redo').innerHTML = icons.redo;
$('btn-zoom-in').innerHTML = icons.zoomIn;
$('btn-zoom-out').innerHTML = icons.zoomOut;
$('btn-finger').innerHTML = icons.finger;
$('btn-export').innerHTML = icons.export;
$('btn-undo').onclick = undo;
$('btn-redo').onclick = redo;
$('btn-zoom-in').onclick = () => zoomCenter(zoom * 1.25);
$('btn-zoom-out').onclick = () => zoomCenter(zoom / 1.25);
$('btn-zoom-reset').onclick = () => zoomCenter(1);
const fingerBtn = $('btn-finger');
const syncFinger = () => fingerBtn.classList.toggle('on', settings.finger);
fingerBtn.onclick = () => {
  settings.finger = !settings.finger;
  saveSettings();
  syncFinger();
  statusPos.textContent = settings.finger ? '손가락으로도 써져요 (스크롤은 두 손가락)' : '펜슬만 필기, 손가락은 스크롤';
};
syncFinger();

$('btn-open').onclick = () => fileInput.click();
fileInput.onchange = async () => {
  const f = fileInput.files?.[0];
  fileInput.value = '';
  if (f) await loadFile(f);
};
async function loadFile(f: File) {
  const buf = await f.arrayBuffer();
  await kvSet('lastPdf', { name: f.name.replace(/\.pdf$/i, ''), data: new Blob([buf], { type: 'application/pdf' }) });
  await openPdf(buf, f.name.replace(/\.pdf$/i, ''));
}
window.addEventListener('dragover', (e) => e.preventDefault());
window.addEventListener('drop', (e) => {
  e.preventDefault();
  const f = e.dataTransfer?.files?.[0];
  if (f && /pdf$/i.test(f.type || f.name)) loadFile(f);
});

// Preview of what Claude will receive later: every stroke with its page and normalized position.
$('btn-export').onclick = () => {
  const out = {
    document: docName,
    coordinateSystem: 'x, y normalized to page width/height (0..1), origin top-left',
    pages: pages
      .filter((p) => p.strokes.length || p.images.length)
      .map((p) => ({
        page: p.index + 1,
        sizePt: [p.wPt, p.hPt],
        strokes: p.strokes.map((s) => ({ id: s.id, tool: s.tool, color: s.color, bbox: strokeBounds(s), points: s.points })),
        images: p.images.map((im) => ({ id: im.id, bbox: [im.x, im.y, im.w, im.h] })),
      })),
  };
  const url = URL.createObjectURL(new Blob([JSON.stringify(out, null, 1)], { type: 'application/json' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = `${docName || 'notes'}.ink.json`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
};

window.addEventListener('keydown', (e) => {
  const mod = e.ctrlKey || e.metaKey;
  const key = e.key.toLowerCase();
  if (mod && key === 'z') {
    e.preventDefault();
    if (e.shiftKey) redo();
    else undo();
  } else if (mod && key === 'y') {
    e.preventDefault();
    redo();
  } else if (mod && key === 'c' && selection) {
    copySelection();
  } else if (mod && key === 'x' && selection) {
    copySelection();
    deleteSelection();
  } else if (mod && key === 'v' && liveClip()) {
    pasteCenter();
  } else if ((key === 'delete' || key === 'backspace') && selection) {
    deleteSelection();
  } else if (key === 'escape') {
    clearSelection();
    clearCapture();
    closePalette();
  }
});

let lastWidth = 0;
new ResizeObserver(() => {
  if (scroller.clientWidth === lastWidth) return;
  lastWidth = scroller.clientWidth;
  layoutPages();
  for (const pv of pages) dropDetail(pv);
  scheduleRerender(120);
}).observe(scroller);

// ---------- boot ----------
async function boot() {
  renderToolbar();
  updateUndoButtons();
  requestPersistence();
  kvSet('clipboard', null).catch(() => {}); // the copy no longer outlives the app (older versions kept it)
  const empty = $('empty');
  empty.hidden = false;
  try {
    const last = await kvGet<{ name: string; data: Blob }>('lastPdf');
    if (last) {
      await openPdf(await last.data.arrayBuffer(), last.name);
    } else {
      const res = await fetch(asset('sample.pdf'));
      await openPdf(await res.arrayBuffer(), '샘플 강의');
    }
    empty.hidden = true;
  } catch (err) {
    empty.innerHTML = `<p>PDF를 열지 못했어요: ${(err as Error).message}</p>`;
    console.error(err);
  }
}
boot();
