import './style.css';
import * as pdfjs from 'pdfjs-dist/legacy/build/pdf.mjs';
import workerUrl from 'pdfjs-dist/legacy/build/pdf.worker.min.mjs?url';
import type { PDFDocumentProxy, PDFPageProxy, RenderTask } from 'pdfjs-dist/legacy/build/pdf.mjs';
import { drawStrokes, hitStroke, HIGHLIGHT_ALPHA, newId, strokeBounds, strokePath, type InkTool, type Stroke, type Tool } from './ink';
import { icons } from './icons';
import { kvGet, kvSet, requestPersistence } from './store';

pdfjs.GlobalWorkerOptions.workerSrc = workerUrl;
const asset = (p: string) => new URL(import.meta.env.BASE_URL + p, location.href).href;

// ---------- settings ----------
const PEN_COLORS = ['#1c1c1e', '#2f5fd0', '#d63a3a', '#1f8a4c'];
const HL_COLORS = ['#ffd60a', '#7bdc6b', '#ff8fc7', '#6cc4ff'];
const PEN_SIZES = [0.0018, 0.003, 0.005]; // fraction of page width
const HL_SIZES = [0.012, 0.018, 0.026];
const ERASER_R = 0.012;
const MAX_CANVAS_PIXELS = 6_000_000; // keeps iPad Safari under its canvas memory limit

interface Settings {
  tool: Tool;
  penColor: string;
  hlColor: string;
  penSize: number;
  hlSize: number;
  finger: boolean;
}
const settings: Settings = {
  tool: 'pen',
  penColor: PEN_COLORS[0],
  hlColor: HL_COLORS[0],
  penSize: 1,
  hlSize: 1,
  finger: false,
  ...JSON.parse(localStorage.getItem('dn-settings') || '{}'),
};
const saveSettings = () => localStorage.setItem('dn-settings', JSON.stringify(settings));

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
  el: HTMLDivElement;
  pdfCanvas: HTMLCanvasElement;
  inkCanvas: HTMLCanvasElement;
  visible: boolean;
  renderedAt: string; // "pxW x pxH" of the current pdf render
  task?: RenderTask;
  strokes: Stroke[];
}

let loadingTask: ReturnType<typeof pdfjs.getDocument> | null = null;
let pdfDoc: PDFDocumentProxy | null = null;
let docKey = '';
let docName = '';
let pages: PageView[] = [];
let zoom = 1;
const pageCache = new Map<number, Promise<PDFPageProxy>>();

type Op =
  | { kind: 'add'; page: number; stroke: Stroke }
  | { kind: 'remove'; items: { page: number; stroke: Stroke; index: number }[] };
let undoStack: Op[] = [];
let redoStack: Op[] = [];

// ---------- layout & rendering ----------
const dpr = () => Math.min(window.devicePixelRatio || 1, 3);
const baseWidth = () => Math.max(280, Math.min(scroller.clientWidth - 32, 1400));

function pixelSize(pv: PageView): [number, number] {
  const cssW = baseWidth() * zoom;
  const cssH = (cssW * pv.hPt) / pv.wPt;
  let w = cssW * dpr();
  let h = cssH * dpr();
  const area = w * h;
  if (area > MAX_CANVAS_PIXELS) {
    const f = Math.sqrt(MAX_CANVAS_PIXELS / area);
    w *= f;
    h *= f;
  }
  return [Math.round(w), Math.round(h)];
}

function layoutPages() {
  const cssW = baseWidth() * zoom;
  for (const pv of pages) {
    pv.el.style.width = `${cssW}px`;
    pv.el.style.height = `${(cssW * pv.hPt) / pv.wPt}px`;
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

function releasePage(pv: PageView) {
  pv.task?.cancel();
  pv.task = undefined;
  pv.pdfCanvas.width = pv.pdfCanvas.height = 0;
  pv.inkCanvas.width = pv.inkCanvas.height = 0;
  pv.renderedAt = '';
}

function redrawInk(pv: PageView) {
  const [w, h] = pixelSize(pv);
  if (pv.inkCanvas.width !== w || pv.inkCanvas.height !== h) {
    pv.inkCanvas.width = w;
    pv.inkCanvas.height = h;
  }
  drawStrokes(pv.inkCanvas.getContext('2d')!, pv.strokes, w, h);
}

async function renderPage(pv: PageView) {
  if (!pdfDoc || !pv.visible) return;
  const [w, h] = pixelSize(pv);
  const key = `${w}x${h}`;
  if (pv.renderedAt !== key) redrawInk(pv);
  if (pv.renderedAt === key || pv.task) return;
  const page = await getPage(pv.index);
  if (!pv.visible) return;
  // Render into a fresh canvas and swap it in when done, so zooming never flashes white.
  const canvas = document.createElement('canvas');
  canvas.className = 'pdf-layer';
  canvas.width = w;
  canvas.height = h;
  const viewport = page.getViewport({ scale: w / pv.wPt });
  const task = page.render({ canvas, viewport, background: '#ffffff' });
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
  // Zoom may have changed while rendering.
  if (pv.visible && pv.renderedAt !== `${pixelSize(pv).join('x')}`) renderPage(pv);
}

let rerenderTimer = 0;
function scheduleRerender(delay = 180) {
  clearTimeout(rerenderTimer);
  rerenderTimer = window.setTimeout(() => {
    for (const pv of pages) if (pv.visible) renderPage(pv);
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
  },
  { root: scroller, rootMargin: '60% 0px' },
);

async function openPdf(data: ArrayBuffer, name: string) {
  await saveNow();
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

  const saved = await kvGet<{ pages: Record<number, Stroke[]> }>(docKey);
  const sizes = await Promise.all(
    Array.from({ length: pdfDoc.numPages }, async (_, i) => {
      const vp = (await getPage(i)).getViewport({ scale: 1 });
      return [vp.width, vp.height];
    }),
  );
  pages = sizes.map(([wPt, hPt], index) => {
    const el = document.createElement('div');
    el.className = 'page';
    el.dataset.index = String(index);
    const pdfCanvas = document.createElement('canvas');
    pdfCanvas.className = 'pdf-layer';
    const inkCanvas = document.createElement('canvas');
    inkCanvas.className = 'ink-layer';
    const label = document.createElement('span');
    label.className = 'page-no';
    label.textContent = String(index + 1);
    el.append(pdfCanvas, inkCanvas, label);
    pagesEl.append(el);
    return { index, wPt, hPt, el, pdfCanvas, inkCanvas, visible: false, renderedAt: '', strokes: saved?.pages?.[index] ?? [] };
  });
  layoutPages();
  scroller.scrollTo(0, 0);
  for (const pv of pages) observer.observe(pv.el);
  const total = pages.reduce((n, p) => n + p.strokes.length, 0);
  statusPos.textContent = total ? `저장된 획 ${total}개를 불러왔어요` : '펜슬로 써보세요';
}

// ---------- saving ----------
// Save right after every change (one write in flight at a time), so closing the app
// a split second after the last stroke never loses it.
let dirty = false;
let saving: Promise<void> | null = null;
async function saveNow(): Promise<void> {
  if (saving) return saving;
  if (!dirty || !docKey) return;
  dirty = false;
  const data: Record<number, Stroke[]> = {};
  for (const pv of pages) if (pv.strokes.length) data[pv.index] = pv.strokes;
  saving = kvSet(docKey, { name: docName, updated: Date.now(), pages: data })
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
// Closing the app or switching away on iPad must never lose the last strokes.
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') saveNow();
});
window.addEventListener('pagehide', () => saveNow());

// ---------- drawing input ----------
interface Active {
  pointerId: number;
  pv: PageView;
  rect: DOMRect;
  stroke?: Stroke;
  removed?: { page: number; stroke: Stroke; index: number }[];
  samples: number;
  started: number;
}
let active: Active | null = null;
const live = document.createElement('canvas');
live.className = 'live-layer';
const liveCtx = live.getContext('2d', { desynchronized: true }) as CanvasRenderingContext2D;

function canDraw(e: PointerEvent) {
  if (e.pointerType === 'pen') return true;
  if (e.pointerType === 'mouse') return e.button === 0;
  return settings.finger && e.isPrimary;
}

function toPoint(e: PointerEvent, a: Active): number[] {
  const x = (e.clientX - a.rect.left) / a.rect.width;
  const y = (e.clientY - a.rect.top) / a.rect.height;
  const p = e.pointerType === 'pen' ? e.pressure || 0.5 : 0.5;
  return [Math.round(x * 1e5) / 1e5, Math.round(y * 1e5) / 1e5, Math.round(p * 1000) / 1000];
}

function eventsOf(e: PointerEvent): PointerEvent[] {
  const list = e.getCoalescedEvents?.();
  return list && list.length ? list : [e];
}

function drawLive(predicted?: number[][]) {
  if (!active) return;
  const { width: w, height: h } = live;
  liveCtx.clearRect(0, 0, w, h);
  const s = active.stroke;
  if (!s) return;
  liveCtx.globalAlpha = s.tool === 'highlighter' ? HIGHLIGHT_ALPHA : 1;
  liveCtx.fillStyle = s.color;
  liveCtx.fill(strokePath(s, w, h, predicted ?? [], false));
}

function drawEraserCursor(pt: number[]) {
  const { width: w, height: h } = live;
  liveCtx.clearRect(0, 0, w, h);
  liveCtx.globalAlpha = 1;
  liveCtx.strokeStyle = 'rgba(60,60,67,.6)';
  liveCtx.lineWidth = Math.max(1, w / 900);
  liveCtx.beginPath();
  liveCtx.arc(pt[0] * w, pt[1] * h, ERASER_R * w, 0, Math.PI * 2);
  liveCtx.stroke();
}

function eraseAt(a: Active, pt: number[]) {
  const aspect = a.pv.hPt / a.pv.wPt;
  let changed = false;
  for (let i = a.pv.strokes.length - 1; i >= 0; i--) {
    const s = a.pv.strokes[i];
    if (hitStroke(s, pt[0], pt[1], ERASER_R, aspect)) {
      a.pv.strokes.splice(i, 1);
      a.removed!.push({ page: a.pv.index, stroke: s, index: i });
      changed = true;
    }
  }
  if (changed) redrawInk(a.pv);
}

function onPointerDown(e: PointerEvent) {
  if (active || !canDraw(e)) return;
  const pageEl = (e.target as Element).closest<HTMLDivElement>('.page');
  const pv = pageEl && pages[Number(pageEl.dataset.index)];
  if (!pv) return;
  e.preventDefault();
  scroller.setPointerCapture(e.pointerId);
  const [w, h] = pixelSize(pv);
  live.width = w;
  live.height = h;
  pv.el.append(live);
  active = { pointerId: e.pointerId, pv, rect: pv.el.getBoundingClientRect(), samples: 0, started: performance.now() };
  const pt = toPoint(e, active);
  if (settings.tool === 'eraser') {
    active.removed = [];
    eraseAt(active, pt);
    drawEraserCursor(pt);
    return;
  }
  const tool = settings.tool as InkTool;
  active.stroke = {
    id: newId(),
    tool,
    color: tool === 'pen' ? settings.penColor : settings.hlColor,
    size: tool === 'pen' ? PEN_SIZES[settings.penSize] : HL_SIZES[settings.hlSize],
    pr: e.pointerType === 'pen' ? 1 : 0,
    points: [pt],
    t: Date.now(),
  };
  drawLive();
}

function onPointerMove(e: PointerEvent) {
  if (!active || e.pointerId !== active.pointerId) return;
  e.preventDefault();
  const evs = eventsOf(e);
  active.samples += evs.length;
  if (active.removed) {
    let last: number[] = [];
    for (const ev of evs) eraseAt(active, (last = toPoint(ev, active)));
    drawEraserCursor(last);
    return;
  }
  for (const ev of evs) active.stroke!.points.push(toPoint(ev, active));
  const predicted = e.getPredictedEvents?.().map((ev) => toPoint(ev, active!));
  drawLive(predicted);
}

function onPointerUp(e: PointerEvent) {
  if (!active || e.pointerId !== active.pointerId) return;
  const a = active;
  active = null;
  live.remove();
  const secs = (performance.now() - a.started) / 1000;
  if (secs > 0.15 && e.pointerType === 'pen') {
    statusRate.textContent = `펜 입력 ${Math.round(a.samples / secs)}회/초`;
  }
  if (a.removed) {
    if (a.removed.length) {
      a.removed.sort((x, y) => x.index - y.index);
      pushOp({ kind: 'remove', items: a.removed });
      scheduleSave();
    }
    return;
  }
  const s = a.stroke!;
  if (e.type === 'pointercancel' && s.points.length < 3) return;
  a.pv.strokes.push(s);
  redrawInk(a.pv);
  pushOp({ kind: 'add', page: a.pv.index, stroke: s });
  const [bx, by, bw, bh] = strokeBounds(s);
  statusPos.textContent =
    `${a.pv.index + 1}쪽 · x ${Math.round(bx * 100)}% y ${Math.round(by * 100)}% · ` +
    `${Math.round(bw * 100)}×${Math.round(bh * 100)}% · 이 쪽 획 ${a.pv.strokes.length}개`;
  scheduleSave();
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
document.addEventListener('contextmenu', (e) => e.preventDefault());

// ---------- undo / redo ----------
function pushOp(op: Op) {
  undoStack.push(op);
  if (undoStack.length > 200) undoStack.shift();
  redoStack = [];
  updateUndoButtons();
}

function applyOp(op: Op, reverse: boolean) {
  const touched = new Set<number>();
  if (op.kind === 'add') {
    const pv = pages[op.page];
    if (reverse) pv.strokes = pv.strokes.filter((s) => s !== op.stroke);
    else pv.strokes.push(op.stroke);
    touched.add(op.page);
  } else {
    if (reverse) {
      for (const it of op.items) pages[it.page].strokes.splice(it.index, 0, it.stroke);
    } else {
      for (const it of op.items) pages[it.page].strokes = pages[it.page].strokes.filter((s) => s !== it.stroke);
    }
    op.items.forEach((it) => touched.add(it.page));
  }
  for (const i of touched) if (pages[i].visible) redrawInk(pages[i]);
  scheduleSave();
}

function undo() {
  const op = undoStack.pop();
  if (!op) return;
  applyOp(op, true);
  redoStack.push(op);
  updateUndoButtons();
}
function redo() {
  const op = redoStack.pop();
  if (!op) return;
  applyOp(op, false);
  undoStack.push(op);
  updateUndoButtons();
}
function updateUndoButtons() {
  ($('btn-undo') as HTMLButtonElement).disabled = !undoStack.length;
  ($('btn-redo') as HTMLButtonElement).disabled = !redoStack.length;
}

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
  const s = clampZoom(zoom * e.scale) / zoom;
  pagesEl.style.transform = `scale(${s})`;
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
function renderToolbar() {
  document.querySelectorAll<HTMLButtonElement>('#tools .tool').forEach((b) => {
    b.innerHTML = icons[b.dataset.tool as Tool];
    b.classList.toggle('on', b.dataset.tool === settings.tool);
  });
  const sw = $('swatches');
  const sz = $('sizes');
  const isHl = settings.tool === 'highlighter';
  const showInk = settings.tool !== 'eraser';
  sw.hidden = sz.hidden = !showInk;
  sw.innerHTML = '';
  sz.innerHTML = '';
  if (!showInk) return;
  for (const c of isHl ? HL_COLORS : PEN_COLORS) {
    const b = document.createElement('button');
    b.className = 'swatch' + ((isHl ? settings.hlColor : settings.penColor) === c ? ' on' : '');
    b.style.setProperty('--c', c);
    b.title = c;
    b.onclick = () => {
      if (isHl) settings.hlColor = c;
      else settings.penColor = c;
      saveSettings();
      renderToolbar();
    };
    sw.append(b);
  }
  [0, 1, 2].forEach((i) => {
    const b = document.createElement('button');
    b.className = 'size' + ((isHl ? settings.hlSize : settings.penSize) === i ? ' on' : '');
    b.innerHTML = `<span style="width:${4 + i * 4}px;height:${4 + i * 4}px"></span>`;
    b.title = ['가늘게', '보통', '굵게'][i];
    b.onclick = () => {
      if (isHl) settings.hlSize = i;
      else settings.penSize = i;
      saveSettings();
      renderToolbar();
    };
    sz.append(b);
  });
}

$('tools').addEventListener('click', (e) => {
  const b = (e.target as Element).closest<HTMLButtonElement>('.tool');
  if (!b) return;
  settings.tool = b.dataset.tool as Tool;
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
// Laptop: drop a PDF anywhere.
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
      .filter((p) => p.strokes.length)
      .map((p) => ({
        page: p.index + 1,
        sizePt: [p.wPt, p.hPt],
        strokes: p.strokes.map((s) => ({ id: s.id, tool: s.tool, color: s.color, bbox: strokeBounds(s), points: s.points })),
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
  if (mod && e.key.toLowerCase() === 'z') {
    e.preventDefault();
    if (e.shiftKey) redo();
    else undo();
  } else if (mod && e.key.toLowerCase() === 'y') {
    e.preventDefault();
    redo();
  }
});

let lastWidth = 0;
new ResizeObserver(() => {
  if (scroller.clientWidth === lastWidth) return;
  lastWidth = scroller.clientWidth;
  layoutPages();
  scheduleRerender(120);
}).observe(scroller);

// ---------- boot ----------
async function boot() {
  renderToolbar();
  updateUndoButtons();
  requestPersistence();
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
