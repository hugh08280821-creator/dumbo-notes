import './style.css';
import type { RenderTask } from 'pdfjs-dist/legacy/build/pdf.mjs';
import { asset, Doc, renderRegion, snapOf, TEXT_FONT, type Ask, type DocPage, type Op, type Question, type Snap, type TextItem } from './doc';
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
import { answersNow, loadAnswers, plainText, questionState, renderMarkdown, thread } from './answers';
import { icons } from './icons';
import { imageURL, putImage } from './images';
import {
  addSemester,
  closeDrawer,
  courseById,
  currentCourseId,
  drawerOpen,
  hideLibrary,
  importPdf,
  itemById,
  itemPdf,
  itemWeek,
  lib,
  libraryVisible,
  loadLibrary,
  makeHooks,
  mountLibrary,
  openDrawer,
  refreshLibrary,
  saveLibrary,
  semesterName,
  setThumb,
  setUpdateReady,
  showLibrary,
  updateHooks,
  type Item,
} from './library';
import { VIEWER } from './mode';
import { closePalette, HL_PRESETS, openPalette, PEN_PRESETS } from './palette';
import { kvDel, kvGet, kvSet, requestPersistence } from './store';
import { lendClaude, studyMeta, studyReady, studyUrl } from './study';
import { jobFor, jobLabel, loadJobs, type Job } from './make';
import { askLaptop, refreshJobs, requestMake, setupSync, syncNow } from './sync';
import { makeNotePdf, PAPERS, type Paper } from './notepdf';
import { askNote, askText, closeMenu, confirmBox, infoBox, openMenu, type MenuItem } from './ui';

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
  textSize: number;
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
  textSize: 1,
  finger: false,
  ...JSON.parse(localStorage.getItem('dn-settings2') || '{}'),
};
const saveSettings = () => localStorage.setItem('dn-settings2', JSON.stringify(settings));

// ---------- DOM ----------
const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const workspace = $<HTMLElement>('workspace');
const statusPos = $<HTMLSpanElement>('status-pos');
const statusRate = $<HTMLSpanElement>('status-rate');
const statusSave = $<HTMLSpanElement>('status-save');
Doc.status = (t) => (statusSave.textContent = t);

// ---------- one page on screen (a document page shown in one pane) ----------
const pageOfEl = new WeakMap<Element, PageView>();

class PageView {
  el: HTMLDivElement;
  pdfCanvas: HTMLCanvasElement;
  detail: HTMLCanvasElement | null = null;
  detailKey = '';
  detailTask?: RenderTask;
  svg: SVGSVGElement;
  imgG: SVGGElement;
  hlG: SVGGElement;
  penG: SVGGElement;
  uiG: SVGGElement;
  textLayer: HTMLDivElement;
  qLayer: HTMLDivElement;
  els = new Map<string, HTMLElement | SVGElement>();
  built = false;
  visible = false;
  renderedAt = '';
  task?: RenderTask;

  constructor(
    public viewer: Viewer,
    public page: DocPage,
  ) {
    const el = document.createElement('div');
    el.className = 'page';
    this.pdfCanvas = document.createElement('canvas');
    this.pdfCanvas.className = 'pdf-layer';
    this.svg = svgEl('svg', { class: 'ink-layer', viewBox: `0 0 ${UNITS} ${page.H}`, preserveAspectRatio: 'none' });
    this.imgG = svgEl('g');
    this.hlG = svgEl('g', { opacity: String(HIGHLIGHT_ALPHA) });
    this.penG = svgEl('g');
    this.uiG = svgEl('g');
    this.svg.append(this.imgG, this.hlG, this.penG, this.uiG);
    this.textLayer = document.createElement('div');
    this.textLayer.className = 'text-layer';
    this.qLayer = document.createElement('div');
    this.qLayer.className = 'q-layer';
    const label = document.createElement('span');
    label.className = 'page-no';
    label.textContent = page.pdf === null ? `${page.index + 1} · 빈 쪽` : String(page.index + 1);
    el.classList.toggle('blank', page.pdf === null);
    el.append(this.pdfCanvas, this.svg, this.textLayer, this.qLayer, label);
    this.el = el;
    pageOfEl.set(el, this);
  }
  get doc() {
    return this.viewer.doc;
  }
  get index() {
    return this.page.index;
  }
  get wPt() {
    return this.page.wPt;
  }
  get hPt() {
    return this.page.hPt;
  }
  get H() {
    return this.page.H;
  }
  get strokes() {
    return this.page.strokes;
  }
  set strokes(v: Stroke[]) {
    this.page.strokes = v;
  }
  get images() {
    return this.page.images;
  }
  set images(v: ImageItem[]) {
    this.page.images = v;
  }
  get texts() {
    return this.page.texts;
  }
  set texts(v: TextItem[]) {
    this.page.texts = v;
  }
}

const snap = (pv: PageView): Snap => snapOf(pv.page);

// ---------- layout ----------
const dpr = () => Math.min(window.devicePixelRatio || 1, 3);

function fullPixelSize(pv: PageView): [number, number] {
  const w = pv.viewer.cssWidth() * dpr();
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

function textEl(tx: TextItem): HTMLDivElement {
  const d = document.createElement('div');
  d.className = 'text-box';
  d.dataset.id = tx.id;
  Object.assign(d.style, {
    left: `${tx.x * 100}%`,
    top: `${tx.y * 100}%`,
    width: `${tx.w * 100}%`,
    fontSize: `calc(var(--pw) * ${tx.size})`,
    color: tx.color,
  });
  d.textContent = tx.text;
  return d;
}

function addText(pv: PageView, tx: TextItem) {
  if (!pv.built) return;
  const el = textEl(tx);
  pv.els.set(tx.id, el);
  pv.textLayer.append(el);
}

function buildInk(pv: PageView) {
  pv.imgG.replaceChildren();
  pv.hlG.replaceChildren();
  pv.penG.replaceChildren();
  pv.textLayer.replaceChildren();
  pv.els.clear();
  pv.built = true;
  for (const im of pv.images) addImage(pv, im);
  for (const s of pv.strokes) addInk(pv, s);
  for (const tx of pv.texts) addText(pv, tx);
  buildQuestions(pv);
  if (editing?.pv === pv) pv.els.get(editing.tx.id)?.style.setProperty('visibility', 'hidden');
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
  pv.textLayer.replaceChildren();
  pv.qLayer.replaceChildren();
  pv.els.clear();
  pv.built = false;
}

async function renderPage(pv: PageView) {
  if (!pv.viewer.alive || !pv.visible) return;
  if (!pv.built) buildInk(pv);
  const [w, h] = basePixelSize(pv);
  const key = `${w}x${h}`;
  if (pv.renderedAt === key || pv.task) return;
  if (pv.page.pdf === null) {
    pv.renderedAt = key; // blank page: the white page is all there is
    return;
  }
  const page = await pv.doc.getPage(pv.page.pdf);
  if (!pv.visible || !pv.viewer.alive) return;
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
  if (!pv.viewer.alive || !pv.visible) return;
  if (pv.page.pdf === null) return dropDetail(pv);
  const [fw, fh] = fullPixelSize(pv);
  if (fw * fh <= MAX_BASE_PIXELS * 1.02) return dropDetail(pv);
  const pr = pv.el.getBoundingClientRect();
  const sr = pv.viewer.scroller.getBoundingClientRect();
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
  const page = await pv.doc.getPage(pv.page.pdf);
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

// ---------- a pane showing one document ----------
const clampZoom = (z: number) => Math.min(4, Math.max(0.5, z));
type GestureEvt = Event & { scale: number; clientX: number; clientY: number };

class Viewer {
  root: HTMLDivElement;
  title: HTMLSpanElement;
  scroller: HTMLElement;
  pagesEl: HTMLDivElement;
  views: PageView[] = [];
  zoom = 1;
  alive = true;
  private observer: IntersectionObserver;
  private ro: ResizeObserver;
  private rerenderTimer = 0;
  private lastWidth = 0;
  private gesture: { fx: number; fy: number } | null = null;

  constructor(
    public doc: Doc,
    public item: Item,
  ) {
    this.root = document.createElement('div');
    this.root.className = 'pane';
    const head = document.createElement('div');
    head.className = 'pane-head';
    this.title = document.createElement('span');
    this.title.className = 'pane-title';
    this.title.textContent = item.name;
    const flip = document.createElement('button');
    flip.className = 'pane-btn';
    flip.textContent = '⇄ 자리 바꾸기';
    flip.onclick = () => swapPanes();
    const swap = document.createElement('button');
    swap.className = 'pane-btn';
    swap.textContent = '다른 문서';
    swap.onclick = () => pickFor(this);
    const close = document.createElement('button');
    close.className = 'pane-btn';
    close.textContent = '닫기';
    close.onclick = () => closePane(this);
    head.append(this.title, flip, swap, close);
    this.scroller = document.createElement('main');
    this.scroller.className = 'scroller';
    this.pagesEl = document.createElement('div');
    this.pagesEl.className = 'pages';
    this.scroller.append(this.pagesEl);
    this.root.append(head, this.scroller);

    this.observer = new IntersectionObserver(
      (entries) => {
        for (const e of entries) {
          const pv = pageOfEl.get(e.target);
          if (!pv) continue;
          pv.visible = e.isIntersecting;
          if (pv.visible) renderPage(pv);
          else releasePage(pv);
        }
        this.scheduleRerender();
      },
      { root: this.scroller, rootMargin: '60% 0px' },
    );
    this.ro = new ResizeObserver(() => {
      if (this.scroller.clientWidth === this.lastWidth || !this.views.length) return;
      this.lastWidth = this.scroller.clientWidth;
      this.layout();
      for (const pv of this.views) dropDetail(pv);
      this.scheduleRerender(120);
    });
    const sc = this.scroller;
    sc.addEventListener(
      'scroll',
      () => {
        this.scheduleRerender();
        hidePasteMenu();
      },
      { passive: true },
    );
    // Safari (iPad/iPhone) pinch: preview with a CSS transform, re-render when the fingers lift.
    sc.addEventListener('gesturestart', (ev) => {
      const e = ev as GestureEvt;
      e.preventDefault();
      if (active) return;
      const r = sc.getBoundingClientRect();
      this.gesture = { fx: e.clientX - r.left, fy: e.clientY - r.top };
      this.pagesEl.style.transformOrigin = `${sc.scrollLeft + this.gesture.fx}px ${sc.scrollTop + this.gesture.fy}px`;
    });
    sc.addEventListener('gesturechange', (ev) => {
      const e = ev as GestureEvt;
      e.preventDefault();
      if (!this.gesture) return;
      this.pagesEl.style.transform = `scale(${clampZoom(this.zoom * e.scale) / this.zoom})`;
    });
    sc.addEventListener('gestureend', (ev) => {
      const e = ev as GestureEvt;
      e.preventDefault();
      if (!this.gesture) return;
      this.pagesEl.style.transform = '';
      this.zoomAt(this.zoom * e.scale, this.gesture.fx, this.gesture.fy);
      this.gesture = null;
    });
    // Laptop: ctrl + wheel / trackpad pinch.
    sc.addEventListener(
      'wheel',
      (e) => {
        if (!e.ctrlKey) return;
        e.preventDefault();
        const r = sc.getBoundingClientRect();
        this.zoomAt(this.zoom * Math.exp(-e.deltaY * 0.01), e.clientX - r.left, e.clientY - r.top);
      },
      { passive: false },
    );
  }

  /** Build the pages once the pane is in the DOM (its width decides their size). */
  mount() {
    this.buildViews();
    this.ro.observe(this.scroller);
  }

  private buildViews() {
    this.views = this.doc.pages.map((p) => new PageView(this, p));
    this.pagesEl.append(...this.views.map((v) => v.el));
    this.lastWidth = this.scroller.clientWidth;
    this.layout();
    for (const pv of this.views) this.observer.observe(pv.el);
  }

  /** Pages were inserted or removed: rebuild the page list, keeping the reading position. */
  remount() {
    const top = this.scroller.scrollTop;
    this.observer.disconnect();
    for (const pv of this.views) releasePage(pv);
    this.pagesEl.replaceChildren();
    this.buildViews();
    this.scroller.scrollTop = top;
  }

  baseWidth() {
    return Math.max(200, Math.min(this.scroller.clientWidth - 32, 1400));
  }
  cssWidth() {
    return this.baseWidth() * this.zoom;
  }

  layout() {
    const w = this.cssWidth();
    for (const pv of this.views) {
      pv.el.style.width = `${w}px`;
      pv.el.style.height = `${(w * pv.hPt) / pv.wPt}px`;
      pv.el.style.setProperty('--pw', `${w}px`); // text boxes size their font from the page width
    }
    if (this === activeViewer) updateZoomLabel();
  }

  scheduleRerender(delay = 160) {
    clearTimeout(this.rerenderTimer);
    this.rerenderTimer = window.setTimeout(() => {
      for (const pv of this.views) {
        if (!pv.visible) continue;
        renderPage(pv);
        renderDetail(pv);
      }
    }, delay);
  }

  /** Zoom keeping the content under (fx, fy) — coords inside the scroller — in place. */
  zoomAt(newZoom: number, fx: number, fy: number) {
    newZoom = clampZoom(newZoom);
    const k = newZoom / this.zoom;
    if (Math.abs(k - 1) < 0.001) return;
    const sc = this.scroller;
    const ox = sc.scrollLeft + fx;
    const oy = sc.scrollTop + fy;
    this.zoom = newZoom;
    this.layout();
    sc.scrollLeft = ox * k - fx;
    sc.scrollTop = oy * k - fy;
    for (const pv of this.views) dropDetail(pv);
    this.scheduleRerender();
  }
  zoomCenter(z: number) {
    this.zoomAt(z, this.scroller.clientWidth / 2, this.scroller.clientHeight / 2);
  }

  /** Page nearest the middle of this pane (keyboard paste target). */
  centerPage(): PageView | undefined {
    const sr = this.scroller.getBoundingClientRect();
    const cy = sr.top + sr.height / 2;
    let best: PageView | undefined;
    let bestD = Infinity;
    for (const pv of this.views) {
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

  /** Reading position as a fraction of the document, so it survives other widths and zooms. */
  get pos() {
    const sc = this.scroller;
    return sc.scrollHeight > 0 ? sc.scrollTop / sc.scrollHeight : 0;
  }
  set pos(f: number) {
    this.scroller.scrollTop = f * this.scroller.scrollHeight;
  }

  destroy() {
    this.alive = false;
    this.observer.disconnect();
    this.ro.disconnect();
    clearTimeout(this.rerenderTimer);
    for (const pv of this.views) releasePage(pv);
    this.root.remove();
  }
}

// ---------- open documents and panes ----------
const docLoads = new Map<string, Promise<Doc>>();

async function acquireDoc(item: Item): Promise<Doc> {
  let p = docLoads.get(item.id);
  if (!p) {
    p = (async () => {
      const data = await itemPdf(item.id);
      if (!data) throw new Error('이 기기에 PDF 파일이 없어요');
      return Doc.open(item.id, item.name, data);
    })();
    docLoads.set(item.id, p);
    p.catch(() => docLoads.delete(item.id));
  }
  const doc = await p;
  doc.users++;
  return doc;
}

async function releaseDoc(doc: Doc) {
  if (--doc.users > 0) return;
  docLoads.delete(doc.id);
  if (doc.thumbStale) await makeThumb(doc);
  await doc.close();
}

/** Library thumbnail: first page with its handwriting. */
async function makeThumb(doc: Doc) {
  const item = itemById(doc.id);
  if (!item) return;
  try {
    const blob = await renderRegion(doc, 0, [0, 0, 1, 1], 420, 'image/jpeg', 0.85);
    await setThumb(item, blob);
    doc.thumbStale = false;
  } catch {
    /* thumbnail is optional */
  }
}

let viewers: Viewer[] = [];
let activeViewer: Viewer | null = null;
let ratio = Number(localStorage.getItem('dn-ratio')) || 0.5;
const divider = document.createElement('div');
divider.className = 'divider';
divider.innerHTML = '<span></span>';

const positions: Record<string, number> = JSON.parse(localStorage.getItem('dn-pos') || '{}');
function rememberPositions() {
  for (const v of viewers) positions[v.item.id] = v.pos;
  localStorage.setItem('dn-pos', JSON.stringify(positions));
}
function saveSession() {
  rememberPositions();
  let study: { id: string; hash: string } | undefined;
  if (studyPane) {
    let hash = '';
    try {
      hash = studyPane.frame.contentWindow?.location.hash.replace(/^#/, '') ?? '';
    } catch {
      /* not loaded yet */
    }
    study = { id: studyPane.id, hash };
  }
  localStorage.setItem('dn-session', JSON.stringify({ panes: viewers.map((v) => v.item.id), study }));
}
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden' && studyPane) saveSession();
});

function setActive(v: Viewer | null) {
  activeViewer = v;
  for (const x of viewers) x.root.classList.toggle('active', x === v && viewers.length > 1);
  updateUndoButtons();
  updateZoomLabel();
  const name = v?.item.name ?? '';
  updateStudyButton();
  $('doc-name').textContent = viewers.length > 1 ? '' : name;
  document.title = name ? `${name} · Dumbo Notes` : 'Dumbo Notes';
}

function layoutPanes() {
  const split = viewers.length === 2;
  workspace.classList.toggle('split', split);
  workspace.classList.toggle('stack', split && window.innerHeight > window.innerWidth);
  // Position comes from CSS order, so swapping sides never moves (and resets) the panes in the DOM.
  viewers.forEach((v, i) => (v.root.style.order = String(i * 2)));
  divider.style.order = '1';
  if (split) {
    viewers[0].root.style.flex = `${ratio} 1 0`;
    viewers[1].root.style.flex = `${1 - ratio} 1 0`;
  } else if (viewers[0]) {
    viewers[0].root.style.flex = '1 1 0';
  }
  $('btn-split').classList.toggle('on', split);
  $('btn-split').title = split ? '한 화면으로 (지금 안 쓰는 쪽 닫기)' : '나란히 보기';
  layoutStudy();
}

// ---------- study app pane (③: the course's study-os app beside the notes) ----------
let studyPane: { el: HTMLElement; id: string; frame: HTMLIFrameElement } | null = null;
let studyShare = Number(localStorage.getItem('dn-study-share')) || 0.46; // of the width (height when stacked)

async function openStudy(id: string, hash = '') {
  if (!(await studyReady(id))) {
    toast('이 학습앱은 아직 이 기기에 없어요 · 집에서 동기화하면 받아요', 5000);
    return;
  }
  const meta = VIEWER ? null : await studyMeta(id);
  const course = lib.courses.find((c) => c.study === id);
  showEditor();
  closeStudy(false);
  // Notes + study app side by side: a second PDF would leave too little room, keep the one in use.
  if (viewers.length > 1) closePane(viewers.find((v) => v !== activeViewer) ?? viewers[1]);
  const el = document.createElement('div');
  el.className = 'study-pane';
  const grip = document.createElement('div');
  grip.className = 'study-grip';
  grip.innerHTML = '<span></span>';
  grip.title = '끌어서 크기 바꾸기';
  grip.onpointerdown = (e) => {
    e.preventDefault();
    grip.setPointerCapture(e.pointerId);
    el.classList.add('resizing');
    const move = (ev: PointerEvent) => {
      const r = workspace.getBoundingClientRect();
      const stack = workspace.classList.contains('stack');
      const f = stack ? (r.bottom - ev.clientY) / r.height : (r.right - ev.clientX) / r.width;
      studyShare = Math.min(0.8, Math.max(0.2, f));
      el.style.flexBasis = `${studyShare * 100}%`;
    };
    const up = () => {
      el.classList.remove('resizing');
      grip.removeEventListener('pointermove', move);
      localStorage.setItem('dn-study-share', String(studyShare));
    };
    grip.addEventListener('pointermove', move);
    grip.addEventListener('pointerup', up, { once: true });
    grip.addEventListener('pointercancel', up, { once: true });
  };
  const head = document.createElement('div');
  head.className = 'study-head';
  const title = document.createElement('b');
  title.textContent = course?.name ?? meta?.title ?? id;
  const home = document.createElement('button');
  home.className = 'tb-btn text';
  home.textContent = '처음 화면';
  home.onclick = () => (frame.src = studyUrl(id));
  const close = document.createElement('button');
  close.className = 'tb-btn icon';
  close.setAttribute('aria-label', '학습앱 닫기');
  close.title = '학습앱 닫기';
  close.textContent = '×';
  close.onclick = () => closeStudy();
  head.append(title, home, close);
  const frame = document.createElement('iframe');
  frame.className = 'study-frame';
  frame.title = `${title.textContent} 학습앱`;
  frame.src = studyUrl(id, hash);
  // Remember where in the app we are, so reopening Dumbo comes back to it.
  frame.onload = () => frame.contentWindow?.addEventListener('hashchange', () => studyPane?.frame === frame && saveSession());
  el.append(grip, head, frame);
  workspace.append(el);
  studyPane = { el, id, frame };
  layoutStudy();
  saveSession();
}

function layoutStudy() {
  // Two PDFs side by side and the study app don't fit together: the second PDF wins (it was asked for last).
  if (studyPane && viewers.length > 1) {
    closeStudy(false);
    saveSession();
  }
  if (studyPane) {
    studyPane.el.style.order = '10';
    studyPane.el.classList.toggle('alone', !viewers.length);
    studyPane.el.style.flexBasis = viewers.length ? `${studyShare * 100}%` : '';

    if (!viewers.length) {
      $('doc-name').textContent = studyPane.el.querySelector('b')?.textContent ?? '';
      document.title = `${$('doc-name').textContent} 학습앱 · Dumbo Notes`;
    }
  }
  // iPad upright: one above the other, else each would be a narrow strip.
  const two = viewers.length === 2 || (!!studyPane && viewers.length === 1);
  workspace.classList.toggle('stack', two && window.innerHeight > window.innerWidth);
  document.body.classList.toggle('study-only', !!studyPane && !viewers.length);
  updateStudyButton();
}

function closeStudy(back = true) {
  if (!studyPane) return;
  studyPane.el.remove();
  studyPane = null;
  layoutStudy();
  if (!back) return;
  if (viewers.length) saveSession();
  else goLibrary();
}

/** Toolbar book: the study app of the active lecture's course, and making that week's material. */
function updateStudyButton() {
  const b = $('btn-study');
  const c = courseById(activeViewer?.item.courseId ?? null);
  b.hidden = !studyPane && !c?.study && !(c && canMake(c.id));
  b.classList.toggle('on', !!studyPane);
  b.title = studyPane ? '학습앱 닫기' : '학습앱 · 학습자료 만들기';
}

async function openStudyAt(studyId: string, week: string) {
  const unit = ((await studyMeta(studyId))?.weeks ?? {})[week];
  openStudy(studyId, unit ? `/u/${encodeURIComponent(unit)}` : '');
}

async function toggleStudy() {
  if (studyPane) return closeStudy();
  const item = activeViewer?.item;
  const c = courseById(item?.courseId ?? null);
  if (!item || !c) return;
  const week = itemWeek(item);
  const items: MenuItem[] = [];
  if (c.study) items.push({ label: `학습앱 열기 · ${week}`, fn: () => openStudyAt(c.study!, week) });
  if (canMake(c.id)) {
    const job = jobFor(c.id, week);
    if (job) items.push({ label: `${week} ${jobLabel(job)}`, fn: () => showJob(job) });
    if (!job || job.status === 'done' || job.status === 'failed')
      items.push({ label: `${week} 학습자료 ${job ? '다시 ' : ''}만들기`, fn: () => startMake(c.id, week) });
  }
  if (items.length === 1 && c.study) return items[0].fn();
  openMenu($('btn-study'), items, c.name);
}

// ---------- 「학습자료 만들기」: the laptop runs Claude Code on a week (make.ts, server/make.ts) ----------
/** Courses with a folder on the laptop (not an app that lives inside study-os, like last semester's). */
const canMake = (courseId: string) => !!courseById(courseId) && !courseId.startsWith('so-');

async function startMake(courseId: string, week: string) {
  const c = courseById(courseId);
  if (!c) return;
  const fresh = !c.study;
  const ok = await confirmBox(
    `${c.name} ${week} 학습자료 만들기`,
    (fresh ? '이 과목은 학습앱이 아직 없어서 새로 만든 뒤 반영해요. ' : '') +
      `노트북이 Claude Code로 ${week}(와 밀린 주차)의 슬라이드·필기·자료를 학습앱에 반영해요. ` +
      '15~40분쯤 걸리고 Claude 사용량을 써요. 끝나면 집 와이파이에서 알아서 받아요.',
    '만들기',
  );
  if (!ok) return;
  try {
    const j = await requestMake(courseId, week);
    toast(j.status === 'queued' ? `${week} 학습자료 만들기를 노트북에 맡겼어요` : `${week} 학습자료 ${jobLabel(j)}`, 4000);
  } catch (e) {
    toast((e as Error).message, 6000);
  }
}

async function showJob(j: Job) {
  if (j.status === 'queued' || j.status === 'running') {
    await refreshJobs().catch(() => null); // where it is now, if the laptop is reachable
    j = jobFor(j.courseId, j.week) ?? j;
  }
  const body = document.createElement('div');
  const c = courseById(j.courseId);
  const mins = (a?: number, b?: number) => Math.max(1, Math.round(((b ?? Date.now()) - (a ?? j.created)) / 60_000));
  const actions: { key: string; label: string; primary?: boolean }[] = [];
  if (j.status === 'done') {
    body.innerHTML = renderMarkdown(j.report || '보고가 비어 있어요.');
    const m = document.createElement('p');
    m.className = 'muted';
    m.textContent = `${mins(j.started, j.finished)}분 걸림 · 도구 ${j.steps ?? 0}번`;
    body.append(m);
    if (c?.study) actions.push({ key: 'open', label: '학습앱 열기', primary: true });
    actions.push({ key: 'again', label: '다시 만들기' });
  } else if (j.status === 'failed') {
    const e = document.createElement('p');
    e.className = 'err';
    e.textContent = j.error || '알 수 없는 오류';
    body.append(e);
    actions.push({ key: 'again', label: '다시 만들기', primary: true });
  } else {
    const p = document.createElement('p');
    p.textContent =
      j.status === 'queued'
        ? '노트북이 앞의 작업을 끝내면 시작해요.'
        : `${j.doing ?? '시작하는 중'} · ${mins(j.started)}분째 · 도구 ${j.steps ?? 0}번`;
    const m = document.createElement('p');
    m.className = 'muted';
    m.textContent = '노트북을 켜 두세요. 끝나면 집 와이파이에서 새 학습앱을 알아서 받아요.';
    body.append(p, m);
  }
  actions.push({ key: 'close', label: '닫기' });
  const r = await infoBox(`${j.course} ${j.week} 학습자료`, body, actions);
  if (r === 'open' && c?.study) openStudyAt(c.study, j.week);
  else if (r === 'again') startMake(j.courseId, j.week);
}

makeHooks.label = (courseId, week) => {
  if (!canMake(courseId)) return null;
  const j = jobFor(courseId, week);
  return j ? jobLabel(j) : '학습자료 만들기';
};
makeHooks.busy = (courseId, week) => {
  const s = jobFor(courseId, week)?.status;
  return s === 'queued' || s === 'running';
};
makeHooks.open = (courseId, week) => {
  const j = jobFor(courseId, week);
  if (j) showJob(j);
  else startMake(courseId, week);
};

function makeChanged(finished: Job[]) {
  if (libraryVisible()) refreshLibrary();
  for (const j of finished)
    toast(
      j.status === 'done'
        ? `${j.course} ${j.week} 학습자료를 만들었어요 · 서재 주차 줄에서 보고 보기`
        : `${j.course} ${j.week} 학습자료 만들기 실패 · 서재 주차 줄에서 보기`,
      6000,
    );
}
window.addEventListener('resize', layoutPanes);

/** Open `item` in pane `slot` (0 = left/top, 1 = right/bottom), replacing what was there. */
async function openInPane(slot: number, item: Item) {
  showEditor();
  const loading = document.createElement('div');
  loading.className = 'pane-loading';
  loading.textContent = `‘${item.name}’ 여는 중…`;
  workspace.append(loading);
  let doc: Doc;
  try {
    doc = await acquireDoc(item);
    await loadAnswers(item.fp).catch(() => null);
  } catch (err) {
    loading.remove();
    toast('열지 못했어요: ' + (err as Error).message);
    if (!viewers.length) goLibrary();
    return;
  } finally {
    loading.remove();
  }
  clearSelection();
  clearCapture();
  rememberPositions();
  item.opened = Date.now();
  saveLibrary();
  const v = new Viewer(doc, item);
  const old = viewers[slot];
  if (old) {
    old.root.replaceWith(v.root);
    old.destroy();
    releaseDoc(old.doc);
  } else if (slot === 0 || !viewers.length) {
    workspace.prepend(v.root);
    slot = 0;
  } else {
    workspace.append(divider, v.root);
  }
  viewers[slot] = v;
  layoutPanes();
  v.mount();
  v.pos = positions[item.id] ?? 0;
  setActive(v);
  saveSession();
  if (!item.thumbAt) makeThumb(doc);
  const n = doc.strokeCount;
  statusPos.textContent = n ? `${item.name} · 저장된 획 ${n}개를 불러왔어요` : `${item.name} · 펜슬로 써보세요`;
}

/** Left ↔ right (top ↔ bottom); each side keeps its size. */
function swapPanes() {
  if (viewers.length < 2) return;
  clearSelection();
  clearCapture();
  viewers.reverse();
  layoutPanes();
  setActive(activeViewer);
  saveSession();
}

/** Open `item` on one side (0 = left/top, 1 = right/bottom). With one pane open, it goes beside it. */
async function openSide(item: Item, side: number) {
  if (viewers.length < 2) {
    await openInPane(1, item);
    if (side === 0) swapPanes();
  } else {
    await openInPane(side, item);
  }
}

// Drop zones shown while a document is dragged out of the drawer.
const dropZones = document.createElement('div');
dropZones.className = 'drop-zones';
dropZones.innerHTML = '<div class="drop-zone"><span></span></div><div class="drop-zone"><span></span></div>';
function sideAt(x: number, y: number): number | null {
  const r = workspace.getBoundingClientRect();
  if (x < r.left || x > r.right || y < r.top || y > r.bottom) return null;
  const stack = window.innerHeight > window.innerWidth;
  return stack ? (y < r.top + r.height / 2 ? 0 : 1) : x < r.left + r.width / 2 ? 0 : 1;
}
function showDropZones() {
  const stack = window.innerHeight > window.innerWidth;
  const split = viewers.length > 1;
  dropZones.classList.toggle('stack', stack);
  const [a, b] = dropZones.querySelectorAll('span');
  const where = stack ? ['위', '아래'] : ['왼쪽', '오른쪽'];
  a.textContent = split ? `${where[0]} 문서 바꾸기` : `${where[0]}에 나란히 열기`;
  b.textContent = split ? `${where[1]} 문서 바꾸기` : `${where[1]}에 나란히 열기`;
  workspace.append(dropZones);
}
function hoverDropZones(x: number, y: number) {
  const side = sideAt(x, y);
  dropZones.querySelectorAll('.drop-zone').forEach((z, i) => z.classList.toggle('on', i === side));
}

function closePane(v: Viewer) {
  if (viewers.length < 2) return goLibrary();
  clearSelection();
  clearCapture();
  rememberPositions();
  viewers = viewers.filter((x) => x !== v);
  v.destroy();
  divider.remove();
  releaseDoc(v.doc);
  layoutPanes();
  setActive(viewers[0]);
  saveSession();
}

async function closeAllPanes() {
  clearSelection();
  clearCapture();
  rememberPositions();
  const old = viewers;
  viewers = [];
  divider.remove();
  setActive(null);
  for (const v of old) v.destroy();
  await Promise.all(old.map((v) => releaseDoc(v.doc)));
}

// Drag the divider to change how much room each side gets.
divider.addEventListener('pointerdown', (e) => {
  e.stopPropagation();
  e.preventDefault();
  try {
    divider.setPointerCapture(e.pointerId);
  } catch {
    /* pointer already gone */
  }
  divider.classList.add('dragging');
  const move = (ev: PointerEvent) => {
    const r = workspace.getBoundingClientRect();
    const stack = workspace.classList.contains('stack');
    const f = stack ? (ev.clientY - r.top) / r.height : (ev.clientX - r.left) / r.width;
    ratio = Math.min(0.8, Math.max(0.2, f));
    layoutPanes();
  };
  const up = () => {
    divider.classList.remove('dragging');
    divider.removeEventListener('pointermove', move);
    divider.removeEventListener('pointerup', up);
    divider.removeEventListener('pointercancel', up);
    localStorage.setItem('dn-ratio', String(ratio));
  };
  divider.addEventListener('pointermove', move);
  divider.addEventListener('pointerup', up);
  divider.addEventListener('pointercancel', up);
});
divider.addEventListener('dblclick', () => {
  ratio = 0.5;
  localStorage.setItem('dn-ratio', '0.5');
  layoutPanes();
});

// ---------- screens: library ↔ editor ----------
function showEditor() {
  hideLibrary();
  document.body.classList.remove('in-library');
}

async function goLibrary() {
  closeDrawer();
  closeStudy(false);
  await closeAllPanes();
  localStorage.setItem('dn-session', JSON.stringify({ panes: [] }));
  document.body.classList.add('in-library');
  document.title = 'Dumbo Notes';
  showLibrary({
    mode: 'browse',
    onOpen: (item) => openInPane(0, item),
    onImport: (files, courseId) => importFiles(files, courseId, (item) => openInPane(0, item)),
    onStudy: (id) => openStudy(id),
    onNewNote: (courseId) => newNote(courseId),
  });
  applyUpdate();
  if (VIEWER) syncNow(true); // the laptop view: pick up what the iPad sent
}

/** Choose a document for a pane from the library (the same PDF is allowed too). */
function pickFor(target: Viewer | null) {
  closeMenu();
  const slot = target ? viewers.indexOf(target) : 1;
  showLibrary({
    mode: 'pick',
    onOpen: (item) => {
      hideLibrary();
      openInPane(slot, item);
    },
    onImport: (files, courseId) =>
      importFiles(files, courseId, (item) => {
        hideLibrary();
        openInPane(slot, item);
      }),
    onCancel: () => hideLibrary(),
  });
}

// ---------- new blank notes (notepdf.ts) ----------
async function newNote(courseId: string | null) {
  const d = new Date();
  const r = await askNote(`노트 ${d.getMonth() + 1}월 ${d.getDate()}일`, PAPERS);
  if (!r) return;
  try {
    const bytes = makeNotePdf(r.paper as Paper);
    const { item } = await importPdf(bytes.buffer.slice(0) as ArrayBuffer, r.name, courseId);
    refreshLibrary();
    await openInPane(0, item);
    toast('새 노트를 만들었어요 · 마지막 쪽에 쓰면 다음 쪽이 생겨요', 3500);
  } catch (e) {
    toast('노트를 만들지 못했어요: ' + (e as Error).message, 5000);
  }
}

async function importFiles(files: File[], courseId: string | null, openOne: (item: Item) => void) {
  const pdfs = files.filter((f) => /pdf$/i.test(f.type || f.name));
  if (!pdfs.length) return toast('PDF 파일만 넣을 수 있어요');
  const done: Item[] = [];
  let dups = 0;
  for (const [i, f] of pdfs.entries()) {
    toast(pdfs.length > 1 ? `가져오는 중… (${i + 1}/${pdfs.length})` : '가져오는 중…', 60_000);
    try {
      const { item, dup } = await importPdf(await f.arrayBuffer(), f.name.replace(/\.pdf$/i, ''), courseId);
      if (dup) dups++;
      done.push(item);
    } catch (err) {
      toast(`${f.name}: 열 수 없는 PDF예요 (${(err as Error).message})`);
      return;
    }
  }
  refreshLibrary();
  toast(dups ? `${done.length - dups}개 추가 · ${dups}개는 이미 서재에 있어요` : `${done.length}개 가져왔어요`);
  if (done.length === 1) openOne(done[0]);
}

let toastTimer = 0;
function toast(text: string, ms = 2600) {
  let t = document.querySelector<HTMLDivElement>('.toast');
  if (!t) {
    t = document.createElement('div');
    t.className = 'toast';
    document.body.append(t);
  }
  t.textContent = text;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => (t!.hidden = true), ms);
}

const saveAll = () => {
  rememberPositions();
  return Promise.all(viewers.map((v) => v.doc.save()));
};
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') saveAll();
});
window.addEventListener('pagehide', saveAll);

// ---------- undo / redo (per document) ----------
/** Re-draw pages of `doc` in every pane except the one that already shows the change. */
function syncViews(doc: Doc, pages: DocPage[], except: Viewer | null = null) {
  for (const v of viewers) {
    if (v.doc !== doc) continue;
    for (const pv of v.views) {
      if (!pv.built || !pages.includes(pv.page)) continue;
      if (v === except) buildQuestions(pv);
      else buildInk(pv);
    }
  }
  refreshQuestionNumbers(doc);
}

function commit(doc: Doc, changes: NonNullable<Op["changes"]>) {
  const same = <T>(a: T[], b: T[]) => a.length === b.length && a.every((x, i) => x === b[i]);
  const real = changes.filter(
    (c) =>
      !same(c.before.strokes, c.after.strokes) ||
      !same(c.before.images, c.after.images) ||
      !same(c.before.texts, c.after.texts) ||
      !same(c.before.questions, c.after.questions),
  );
  if (!real.length) return;
  // A note grows by itself: writing on its last (empty) page adds the next one, undone together.
  const last = doc.pages[doc.pages.length - 1];
  const empty = (s: Snap) => !s.strokes.length && !s.images.length && !s.texts.length && !s.questions.length;
  const grow = doc.paper && real.some((c) => c.page === last && empty(c.before) && !empty(c.after));
  if (grow) {
    const before = doc.pages.slice();
    const page: DocPage = {
      id: newId(), pdf: last.pdf ?? 0, index: 0, wPt: last.wPt, hPt: last.hPt, H: last.H,
      strokes: [], images: [], texts: [], questions: [],
    };
    const after = [...before, page];
    doc.undo.push({ changes: real, layout: { before, after } });
    setLayout(doc, after.slice());
  } else doc.undo.push({ changes: real });
  if (doc.undo.length > 200) doc.undo.shift();
  doc.redo = [];
  syncViews(doc, real.map((c) => c.page), activeViewer);
  updateUndoButtons();
  doc.changed();
}

function applySnapshot(doc: Doc, op: Op, reverse: boolean) {
  if (op.layout) {
    setLayout(doc, (reverse ? op.layout.before : op.layout.after).slice());
  }
  for (const c of op.changes ?? []) {
    const s = reverse ? c.before : c.after;
    Object.assign(c.page, snapOfCopy(s));
  }
  if (op.changes) syncViews(doc, op.changes.map((c) => c.page));
  doc.changed();
}
const snapOfCopy = (s: Snap): Snap => ({
  strokes: s.strokes.slice(),
  images: s.images.slice(),
  texts: s.texts.slice(),
  questions: s.questions.slice(),
});

/** Insert or remove pages: every pane showing the document rebuilds its page list. */
function setLayout(doc: Doc, pages: DocPage[]) {
  clearSelection();
  clearCapture();
  finishEditing();
  doc.pages = pages;
  doc.reindex();
  for (const v of viewers) if (v.doc === doc) v.remount();
  refreshQuestionNumbers(doc);
  const item = itemById(doc.id);
  if (item && item.pages !== pages.length) {
    item.pages = pages.length;
    saveLibrary();
  }
}

function commitLayout(doc: Doc, before: DocPage[], after: DocPage[]) {
  doc.undo.push({ layout: { before, after } });
  if (doc.undo.length > 200) doc.undo.shift();
  doc.redo = [];
  setLayout(doc, after.slice());
  updateUndoButtons();
  doc.changed();
}

function undo() {
  const doc = activeViewer?.doc;
  if (!doc) return;
  clearSelection();
  const op = doc.undo.pop();
  if (!op) return;
  applySnapshot(doc, op, true);
  doc.redo.push(op);
  updateUndoButtons();
}
function redo() {
  const doc = activeViewer?.doc;
  if (!doc) return;
  clearSelection();
  const op = doc.redo.pop();
  if (!op) return;
  applySnapshot(doc, op, false);
  doc.undo.push(op);
  updateUndoButtons();
}
function updateUndoButtons() {
  updateQuestionButton();
  const doc = activeViewer?.doc;
  ($('btn-undo') as HTMLButtonElement).disabled = !doc?.undo.length;
  ($('btn-redo') as HTMLButtonElement).disabled = !doc?.redo.length;
}
function updateZoomLabel() {
  $('btn-zoom-reset').textContent = `${Math.round((activeViewer?.zoom ?? 1) * 100)}%`;
}

// ---------- pointer helpers ----------
function canDraw(e: PointerEvent) {
  if (VIEWER) return false; // the laptop only shows the notes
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
  const el = (target as Element | null)?.closest?.('.page');
  return el ? pageOfEl.get(el) : undefined;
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
  overlay: HTMLDivElement;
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
interface TextTapGesture {
  kind: 'texttap';
  pointerId: number;
  pv: PageView;
  pt: number[];
  x: number;
  y: number;
}
let active: InkGesture | EraseGesture | LassoGesture | RectGesture | DragGesture | TextTapGesture | null = null;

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
  commit(g.pv.doc, [{ page: g.pv.page, before, after: snap(g.pv) }]);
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
  commit(g.pv.doc, [{ page: g.pv.page, before: g.before, after: snap(g.pv) }]);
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
  texts: TextItem[];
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
const selectedTexts = () => (selection ? selection.pv.texts.filter((t) => selection!.ids.has(t.id)) : []);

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
    ...g.pv.texts.filter((t) => imageInLasso(t, g.poly)).map((t) => t.id),
  ]);
  if (ids.size) showSelection(g.pv, ids);
  else showEmptyLasso(g.pv, xs, ys);
}

/** Nothing written inside the lasso: it can still mark printed PDF content as a question. */
function showEmptyLasso(pv: PageView, xs: number[], ys: number[]) {
  clearSelection();
  const x = clamp01(Math.min(...xs));
  const y = clamp01(Math.min(...ys));
  const w = clamp01(Math.max(...xs)) - x;
  const h = clamp01(Math.max(...ys)) - y;
  const box = document.createElement('div');
  box.className = 'sel-box empty';
  Object.assign(box.style, { left: `${x * 100}%`, top: `${y * 100}%`, width: `${w * 100}%`, height: `${h * 100}%` });
  const menu = document.createElement('div');
  menu.className = 'sel-menu' + (y < 0.12 ? ' below' : '');
  const b = document.createElement('button');
  b.innerHTML = `${icons.question}<span>질문</span>`;
  b.onclick = (ev) => {
    ev.stopPropagation();
    clearSelection();
    addQuestion(pv, [x, y, w, h]);
  };
  menu.append(b);
  box.append(menu);
  pv.el.append(box);
  selection = { pv, ids: new Set(), box };
  statusPos.textContent = '필기는 없어요 · 이 영역을 질문으로 표시할 수 있어요';
}

function showSelection(pv: PageView, ids: Set<string>) {
  clearSelection();
  const strokes = pv.strokes.filter((s) => ids.has(s.id));
  const images = pv.images.filter((im) => ids.has(im.id));
  const texts = pv.texts.filter((t) => ids.has(t.id));
  if (!strokes.length && !images.length && !texts.length) return;
  const [x, y, w, h] = inkBounds(strokes, pv.hPt / pv.wPt, [...images, ...texts]);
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
  const first = strokes[0]?.color ?? texts[0]?.color;
  if (first) {
    btn('색', `<i class="dot" style="--c:${first}"></i>`, (b) =>
      openPalette(b, strokes.length && strokes.every((s) => s.tool === 'highlighter') ? HL_PRESETS : PEN_PRESETS, first, recolorSelection, '선택한 필기 색'),
    );
  }
  btn('질문', icons.question, () => {
    const r = [x - pad, y - pad * (pv.wPt / pv.hPt), w + pad * 2, h + pad * 2 * (pv.wPt / pv.hPt)];
    clearSelection();
    addQuestion(pv, r);
  });
  box.append(handle, menu);
  pv.el.append(box);
  selection = { pv, ids, box };
  statusPos.textContent = `${strokes.length + images.length + texts.length}개 선택됨 · 끌어서 이동, 모서리로 크기 조절`;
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
  setClipboard({ strokes: selectedStrokes(), images: selectedImages(), texts: selectedTexts(), aspect: pv.hPt / pv.wPt });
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
  pv.texts = pv.texts.filter((t) => !ids.has(t.id));
  buildInk(pv);
  commit(pv.doc, [{ page: pv.page, before, after: snap(pv) }]);
}

function recolorSelection(color: string) {
  if (!selection) return;
  const pv = selection.pv;
  const ids = selection.ids;
  const before = snap(pv);
  pv.strokes = pv.strokes.map((s) => (ids.has(s.id) ? { ...s, color } : s));
  pv.texts = pv.texts.map((t) => (ids.has(t.id) ? { ...t, color } : t));
  buildInk(pv);
  commit(pv.doc, [{ page: pv.page, before, after: snap(pv) }]);
  showSelection(pv, ids);
}

/** Paste the clipboard centred on (tx, ty) of a page, keeping its shape on any page size. */
function pasteAt(pv: PageView, tx: number, ty: number) {
  const clipboard = liveClip();
  if (!clipboard) return;
  clipAt = Date.now(); // pasting keeps it alive for another round
  const a0 = clipboard.aspect;
  const a1 = pv.hPt / pv.wPt;
  const [bx, by, bw, bh] = inkBounds(clipboard.strokes, a0, [...clipboard.images, ...clipboard.texts]);
  // Work in page widths (y × aspect) so nothing gets stretched.
  const dX = tx - (bx + bw / 2);
  const dY = ty * a1 - (by + bh / 2) * a0;
  const mx = (x: number) => x + dX;
  const my = (y: number) => (y * a0 + dY) / a1;
  const strokes = clipboard.strokes.map((s) => mapStroke(s, (x, y) => [mx(x), my(y)], 1, false));
  const images = clipboard.images.map((im) => ({ ...im, id: newId(), x: mx(im.x), y: my(im.y), h: (im.h * a0) / a1, t: Date.now() }));
  const texts = clipboard.texts.map((t) => ({ ...t, id: newId(), x: mx(t.x), y: my(t.y), h: (t.h * a0) / a1, t: Date.now() }));
  const before = snap(pv);
  pv.strokes.push(...strokes);
  pv.images.push(...images);
  pv.texts.push(...texts);
  if (pv.built) {
    images.forEach((im) => addImage(pv, im));
    strokes.forEach((s) => addInk(pv, s));
    texts.forEach((t) => addText(pv, t));
  }
  commit(pv.doc, [{ page: pv.page, before, after: snap(pv) }]);
  showSelection(pv, new Set([...strokes, ...images, ...texts].map((x) => x.id)));
}

function pasteCenter() {
  const pv = activeViewer?.centerPage();
  if (!pv) return;
  const r = pv.el.getBoundingClientRect();
  const sr = pv.viewer.scroller.getBoundingClientRect();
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

function captureName(pv: PageView) {
  const t = new Date();
  const stamp = `${t.getMonth() + 1}${String(t.getDate()).padStart(2, '0')}_${String(t.getHours()).padStart(2, '0')}${String(t.getMinutes()).padStart(2, '0')}${String(t.getSeconds()).padStart(2, '0')}`;
  return `${pv.viewer.item.name || 'notes'}_${pv.index + 1}쪽_${stamp}.png`;
}

function showCapture(pv: PageView, [x, y, w, h]: number[]) {
  clearCapture();
  const box = document.createElement('div');
  box.className = 'cap-box';
  Object.assign(box.style, { left: `${x * 100}%`, top: `${y * 100}%`, width: `${w * 100}%`, height: `${h * 100}%` });
  const menu = document.createElement('div');
  menu.className = 'sel-menu' + (y < 0.12 ? ' below' : '');
  const cap: Capture = { pv, box, blob: renderRegion(pv.doc, pv.index, [x, y, w, h]), ready: null };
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
      setClipboard({ strokes: [], images: [{ id: newId(), blob: key, x, y, w, h, t: Date.now() }], texts: [], aspect: pv.hPt / pv.wPt });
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
  const overlay = document.createElement('div');
  overlay.className = 'drag-overlay';
  Object.assign(overlay.style, { left: `${pr.left}px`, top: `${pr.top}px`, width: `${pr.width}px`, height: `${pr.height}px` });
  overlay.style.setProperty('--pw', `${pr.width}px`);
  overlay.style.transformOrigin = `${br.left - pr.left}px ${br.top - pr.top}px`;
  const svg = svgEl('svg', { viewBox: `0 0 ${UNITS} ${pv.H}`, preserveAspectRatio: 'none' });
  const img = svgEl('g');
  const hl = svgEl('g', { opacity: String(HIGHLIGHT_ALPHA) });
  const pen = svgEl('g');
  svg.append(img, hl, pen);
  overlay.append(svg);
  for (const t of selectedTexts()) {
    overlay.append(textEl(t));
    pv.els.get(t.id)?.style.setProperty('visibility', 'hidden');
  }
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
  svg.append(outline);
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
  const texts = selectedTexts();
  const sr = src.el.getBoundingClientRect();
  const br = selection.box.getBoundingClientRect();
  // Where does the middle of the moved selection land?
  const cx = g.originX + g.dx + (br.width * g.k) / 2;
  const cy = g.originY + g.dy + (br.height * g.k) / 2;
  const dst = viewers.flatMap((v) => v.views).find((p) => {
    if (!p.visible) return false;
    // A page counts only where its pane shows it (pages scrolled under the other pane don't).
    const pr = p.viewer.scroller.getBoundingClientRect();
    if (cx < pr.left || cx > pr.right || cy < pr.top || cy > pr.bottom) return false;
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
  const movedTexts = texts.map((t) => {
    const [x, y] = mapXY(t.x, t.y);
    const kw = (g.k * sr.width) / dr.width;
    return { ...t, x, y, w: t.w * kw, h: (t.h * g.k * sr.height) / dr.height, size: t.size * kw };
  });
  const changes: NonNullable<Op['changes']> = [];
  const srcBefore = snap(src);
  const dstBefore = snap(dst);
  clearSelection();
  if (g.dx === 0 && g.dy === 0 && g.k === 1) {
    showSelection(src, ids);
    return;
  }
  src.strokes = src.strokes.filter((s) => !ids.has(s.id));
  src.images = src.images.filter((im) => !ids.has(im.id));
  src.texts = src.texts.filter((t) => !ids.has(t.id));
  dst.strokes = dst.strokes.concat(moved);
  dst.images = dst.images.concat(movedImages);
  dst.texts = dst.texts.concat(movedTexts);
  buildInk(src);
  if (dst !== src) buildInk(dst);
  if (dst.doc !== src.doc) {
    // Moved into the other document (side by side): each keeps its own undo.
    commit(src.doc, [{ page: src.page, before: srcBefore, after: snap(src) }]);
    commit(dst.doc, [{ page: dst.page, before: dstBefore, after: snap(dst) }]);
  } else {
    changes.push({ page: src.page, before: srcBefore, after: snap(src) });
    if (dst.page !== src.page) changes.push({ page: dst.page, before: dstBefore, after: snap(dst) });
    commit(src.doc, changes);
  }
  setActive(dst.viewer);
  showSelection(dst, ids);
}

// ---------- text boxes ----------
const TEXT_SIZES = [0.016, 0.022, 0.032]; // font size, fraction of page width
interface Editing {
  pv: PageView;
  tx: TextItem;
  isNew: boolean;
  el: HTMLTextAreaElement;
  before: Snap;
}
let editing: Editing | null = null;
let editEndedBy = -1;

const textAt = (pv: PageView, [x, y]: number[]) =>
  pv.texts
    .slice()
    .reverse()
    .find((t) => x >= t.x && x <= t.x + t.w && y >= t.y && y <= t.y + Math.max(t.h, 0.02));

/** Text tool tap: edit the box under the tap, or start a new one there. */
function textTap(pv: PageView, pt: number[]) {
  finishEditing();
  clearSelection();
  const hit = textAt(pv, pt);
  if (hit) return editText(pv, hit, false);
  const size = TEXT_SIZES[settings.textSize];
  const aspect = pv.hPt / pv.wPt;
  const tx: TextItem = {
    id: newId(),
    x: clamp01(Math.min(pt[0], 0.97 - 0.3)),
    y: clamp01(pt[1] - (size * 0.8) / aspect),
    w: Math.min(0.45, Math.max(0.3, 0.97 - pt[0])),
    h: 0,
    text: '',
    size,
    color: settings.penColors[settings.penIdx],
    t: Date.now(),
  };
  editText(pv, tx, true);
}

function editText(pv: PageView, tx: TextItem, isNew: boolean) {
  const el = document.createElement('textarea');
  el.className = 'text-editor';
  el.value = tx.text;
  el.placeholder = '입력…';
  el.rows = 1;
  el.spellcheck = false;
  Object.assign(el.style, {
    left: `${tx.x * 100}%`,
    top: `${tx.y * 100}%`,
    width: `${tx.w * 100}%`,
    fontSize: `calc(var(--pw) * ${tx.size})`,
    color: tx.color,
  });
  const grow = () => {
    el.style.height = 'auto';
    el.style.height = `${el.scrollHeight}px`;
  };
  el.addEventListener('input', grow);
  el.addEventListener('blur', () => finishEditing());
  el.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') el.blur();
  });
  pv.els.get(tx.id)?.style.setProperty('visibility', 'hidden');
  pv.textLayer.append(el);
  editing = { pv, tx, isNew, el, before: snap(pv) };
  grow();
  el.focus(); // same tap: iPad shows the keyboard (or Scribble with the pencil)
  statusPos.textContent = '글자를 입력하세요 · 바깥을 누르면 끝나요';
}

function finishEditing() {
  const ed = editing;
  if (!ed) return;
  editing = null;
  const { pv, tx, el } = ed;
  const text = el.value.replace(/\s+$/, '');
  const pageH = pv.el.getBoundingClientRect().height || 1;
  const h = el.getBoundingClientRect().height / pageH;
  el.remove();
  const updated: TextItem = { ...tx, text, h, color: el.style.color || tx.color };
  if (!text) {
    pv.texts = pv.texts.filter((t) => t.id !== tx.id);
  } else if (ed.isNew) {
    pv.texts = pv.texts.concat(updated);
  } else {
    pv.texts = pv.texts.map((t) => (t.id === tx.id ? updated : t));
  }
  if (pv.built) buildInk(pv);
  commit(pv.doc, [{ page: pv.page, before: ed.before, after: snap(pv) }]);
}

/** Toolbar colour/size changes also apply to the box being typed in. */
function styleEditing(patch: Partial<Pick<TextItem, 'size' | 'color'>>) {
  if (!editing) return;
  Object.assign(editing.tx, patch);
  if (patch.size) editing.el.style.fontSize = `calc(var(--pw) * ${patch.size})`;
  if (patch.color) editing.el.style.color = patch.color;
  editing.el.dispatchEvent(new Event('input'));
}

// ---------- questions (for Claude) ----------
/** Number questions through the document: page order, then when they were made. */
function questionNumbers(doc: Doc) {
  const n = new Map<string, number>();
  for (const p of doc.pages) for (const q of p.questions.slice().sort((a, b) => a.t - b.t)) n.set(q.id, n.size + 1);
  return n;
}

function buildQuestions(pv: PageView) {
  pv.qLayer.replaceChildren();
  if (!pv.page.questions.length) return;
  const nums = questionNumbers(pv.doc);
  const ans = answersNow(itemById(pv.doc.id)?.fp);
  for (const q of pv.page.questions) {
    const box = document.createElement('div');
    const state = questionState(q, ans);
    box.className = `q-mark ${q.resolved ? 'resolved' : state}`;
    Object.assign(box.style, { left: `${q.x * 100}%`, top: `${q.y * 100}%`, width: `${q.w * 100}%`, height: `${q.h * 100}%` });
    const badge = document.createElement('button');
    badge.className = 'q-badge';
    badge.dataset.qid = q.id;
    badge.innerHTML = `<b>Q${nums.get(q.id)}</b>`;
    if (q.note) {
      const note = document.createElement('span');
      note.textContent = q.note;
      badge.append(note);
    }
    const tag = document.createElement('i');
    tag.className = 'q-state';
    tag.textContent = q.resolved ? '해결' : state === 'answered' ? '답' : '…';
    tag.title = q.resolved ? '해결됨' : state === 'answered' ? '답이 왔어요' : '노트북에서 답을 기다리는 중';
    badge.append(tag);
    // pointerup, not click: the pencil's touches are cancelled on the page, so it never clicks.
    badge.addEventListener('pointerup', (e) => {
      e.stopPropagation();
      openQaCard(pv, q.id, badge);
    });
    box.append(badge);
    pv.qLayer.append(box);
  }
}

function refreshQuestionNumbers(doc: Doc) {
  for (const v of viewers) if (v.doc === doc) for (const pv of v.views) if (pv.built) buildQuestions(pv);
  updateQuestionButton();
}

async function addQuestion(pv: PageView, [x, y, w, h]: number[]) {
  const before = snap(pv);
  const q: Question = { id: newId(), x: clamp01(x), y: clamp01(y), w, h, note: '', t: Date.now() };
  pv.page.questions = pv.page.questions.concat(q);
  commit(pv.doc, [{ page: pv.page, before, after: snap(pv) }]);
  buildQuestions(pv);
  const n = questionNumbers(pv.doc).get(q.id);
  const note = await askText(`Q${n} 메모 (안 써도 돼요)`, '', '저장', { optional: true, placeholder: '궁금한 점을 적거나 비워 두세요' });
  if (note) setQuestionNote(pv.doc, pv.page, q.id, note);
  statusPos.textContent = `Q${n} 표시했어요 · 집 와이파이면 바로 노트북으로 가고, 아니면 집에서 동기화할 때 가요`;
  sendQuestionsSoon();
}

/** At home the laptop gets new questions right away; elsewhere the quiet sync just finds no laptop. */
let sendTimer: ReturnType<typeof setTimeout> | null = null;
function sendQuestionsSoon() {
  if (VIEWER) return;
  if (sendTimer) clearTimeout(sendTimer);
  sendTimer = setTimeout(() => {
    sendTimer = null;
    syncNow(true);
  }, 1500);
}

function setQuestionNote(doc: Doc, page: DocPage, id: string, note: string) {
  const before = snapOf(page);
  page.questions = page.questions.map((q) => (q.id === id ? { ...q, note } : q));
  commit(doc, [{ page, before, after: snapOf(page) }]);
  syncViews(doc, [page]);
}

function questionMenu(pv: PageView, q: Question, anchor: Element) {
  const n = questionNumbers(pv.doc).get(q.id);
  if (VIEWER) return openMenu(anchor, [], q.note ? `Q${n} · ${q.note}` : `Q${n}`);
  openMenu(
    anchor,
    [
      {
        label: q.note ? '메모 고치기' : '메모 쓰기',
        fn: async () => {
          const note = await askText(`Q${n} 메모`, q.note, '저장', { optional: true, placeholder: '궁금한 점' });
          if (note !== null) {
            setQuestionNote(pv.doc, pv.page, q.id, note);
            sendQuestionsSoon();
          }
          renderQaCard();
        },
      },
      {
        label: '질문 표시 지우기',
        danger: true,
        fn: () => {
          const before = snap(pv);
          pv.page.questions = pv.page.questions.filter((x) => x.id !== q.id);
          commit(pv.doc, [{ page: pv.page, before, after: snap(pv) }]);
          syncViews(pv.doc, [pv.page]);
          closeQaCard();
        },
      },
    ],
    q.note ? `Q${n} · ${q.note}` : `Q${n}`,
  );
}

// ---------- answer card (M3) ----------
let qaCard: { el: HTMLElement; pv: PageView; qid: string; anchor: Element; cleanup: () => void } | null = null;

function closeQaCard() {
  qaCard?.cleanup();
  qaCard?.el.remove();
  qaCard = null;
}

/** Change one question (asks, resolved…) as an undoable edit. */
function updateQuestion(pv: PageView, qid: string, fn: (q: Question) => Question) {
  const before = snapOf(pv.page);
  pv.page.questions = pv.page.questions.map((q) => (q.id === qid ? fn(q) : q));
  commit(pv.doc, [{ page: pv.page, before, after: snapOf(pv.page) }]);
  syncViews(pv.doc, [pv.page]);
}

function addAsk(pv: PageView, qid: string, kind: Ask['kind'], text: string) {
  updateQuestion(pv, qid, (q) => ({ ...q, resolved: false, asks: [...(q.asks ?? []), { id: newId(), kind, text, t: Date.now() }] }));
  statusPos.textContent = '노트북에 보낼게요 · 집 와이파이가 아니면 집에서 동기화할 때 가요';
  sendQuestionsSoon();
}

/** The answer as a text box under the question, on the page. */
function pasteAnswer(pv: PageView, q: Question, md: string) {
  const before = snap(pv);
  const size = TEXT_SIZES[0];
  const x = clamp01(Math.min(q.x, 0.55));
  const tx: TextItem = {
    id: newId(),
    x,
    y: clamp01(Math.min(q.y + q.h + 0.01, 0.92)),
    w: Math.max(0.4, Math.min(0.97 - x, Math.max(q.w, 0.5))),
    h: 0,
    text: plainText(md),
    size,
    color: '#1d4ed8',
    t: Date.now(),
  };
  pv.texts = pv.texts.concat(tx);
  if (pv.built) buildInk(pv);
  const el = pv.els.get(tx.id);
  const pageH = pv.el.getBoundingClientRect().height || 1;
  if (el) {
    const h = el.getBoundingClientRect().height / pageH;
    pv.texts = pv.texts.map((t) => (t.id === tx.id ? { ...t, h } : t));
  }
  commit(pv.doc, [{ page: pv.page, before, after: snap(pv) }]);
  statusPos.textContent = '답을 글 상자로 붙였어요 · 텍스트 도구로 고칠 수 있어요';
}

function openQaCard(pv: PageView, qid: string, anchor: Element) {
  closeMenu();
  closeQaCard();
  const el = document.createElement('div');
  el.className = 'qa-card';
  document.body.append(el);
  const outside = (e: PointerEvent) => {
    const t = e.target as Element;
    if (!el.contains(t) && !t.closest?.('.menu, dialog')) closeQaCard();
  };
  const key = (e: KeyboardEvent) => e.key === 'Escape' && closeQaCard();
  setTimeout(() => document.addEventListener('pointerdown', outside, true));
  document.addEventListener('keydown', key);
  qaCard = {
    el, pv, qid, anchor,
    cleanup: () => {
      document.removeEventListener('pointerdown', outside, true);
      document.removeEventListener('keydown', key);
    },
  };
  renderQaCard();
}

function renderQaCard() {
  if (!qaCard) return;
  const { el, pv, qid, anchor } = qaCard;
  const q = pv.page.questions.find((x) => x.id === qid);
  if (!q) return closeQaCard();
  const n = questionNumbers(pv.doc).get(q.id);
  const turns = thread(q, answersNow(itemById(pv.doc.id)?.fp));
  const last = turns[turns.length - 1];
  el.replaceChildren();

  const head = document.createElement('div');
  head.className = 'qa-head';
  head.innerHTML = `<b>Q${n}</b><span>${pv.index + 1}쪽</span>`;
  if (q.resolved) head.insertAdjacentHTML('beforeend', '<em class="qa-done">해결됨</em>');
  const close = document.createElement('button');
  close.className = 'qa-x';
  close.setAttribute('aria-label', '닫기');
  close.textContent = '×';
  close.onclick = closeQaCard;
  if (!VIEWER) {
    const more = document.createElement('button');
    more.className = 'qa-x qa-more';
    more.setAttribute('aria-label', '메모 고치기, 질문 표시 지우기');
    more.textContent = '⋯';
    more.onclick = (e) => {
      e.stopPropagation();
      questionMenu(pv, q, more);
    };
    head.append(more);
  }
  head.append(close);
  el.append(head);

  const body = document.createElement('div');
  body.className = 'qa-body';
  for (const t of turns) {
    const ask = document.createElement('div');
    ask.className = `qa-ask ${t.kind}`;
    ask.textContent =
      t.kind === 'redo' ? '다시 답해 달라고 했어요' : t.text || (t.kind === 'first' ? '(메모 없이 이 부분을 표시했어요)' : '');
    body.append(ask);
    const a = document.createElement('div');
    if (t.answer) {
      a.className = 'qa-answer';
      a.innerHTML = renderMarkdown(t.answer.a);
    } else {
      a.className = 'qa-answer pending';
      a.textContent = '노트북에서 답을 만드는 중이에요 · 집에서 동기화하면 와요';
    }
    body.append(a);
  }
  el.append(body);

  if (!VIEWER) {
    const row = document.createElement('div');
    row.className = 'qa-actions';
    const btn = (label: string, fn: () => void, cls = '') => {
      const b = document.createElement('button');
      b.textContent = label;
      if (cls) b.className = cls;
      b.onclick = (e) => {
        e.stopPropagation();
        fn();
      };
      row.append(b);
      return b;
    };
    btn('이어서 묻기', async () => {
      const text = await askText(`Q${n} 이어서 묻기`, '', '보내기', { placeholder: '더 궁금한 점' });
      if (text) addAsk(pv, q.id, 'follow', text);
      renderQaCard();
    });
    if (last.answer) {
      btn('다시 답하기', () => {
        addAsk(pv, q.id, 'redo', '');
        renderQaCard();
      });
      btn('필기로 붙이기', () => {
        pasteAnswer(pv, q, last.answer!.a);
        closeQaCard();
      });
    }
    btn(q.resolved ? '해결 취소' : '해결됨', () => {
      updateQuestion(pv, q.id, (x) => ({ ...x, resolved: !x.resolved }));
      renderQaCard();
    }, 'qa-resolve');
    el.append(row);
  }

  // Beside the question, inside the window (the badge may have been rebuilt meanwhile).
  const badge = anchor.isConnected ? anchor : pv.qLayer.querySelector(`[data-qid="${q.id}"]`);
  if (badge) qaCard.anchor = badge;
  const r = (badge ?? anchor).getBoundingClientRect();
  const w = el.offsetWidth;
  const h = el.offsetHeight;
  let left = Math.min(Math.max(8, r.left), window.innerWidth - w - 8);
  let top = r.bottom + 6;
  if (top + h > window.innerHeight - 8) top = Math.max(8, r.top - h - 6);
  el.style.left = `${left}px`;
  el.style.top = `${top}px`;
}

/** New answers arrived from the laptop. */
function answersChanged() {
  for (const v of viewers) refreshQuestionNumbers(v.doc);
  renderQaCard();
}

function updateQuestionButton() {
  const doc = activeViewer?.doc;
  const n = doc ? doc.pages.reduce((k, p) => k + p.questions.length, 0) : 0;
  const b = $('btn-questions');
  b.dataset.count = n ? String(n) : '';
}

/** Toolbar Q: every question in the document in front; tap one to go there. */
function questionList(anchor: Element) {
  const v = activeViewer;
  if (!v) return;
  const nums = questionNumbers(v.doc);
  const items = v.doc.pages.flatMap((p) =>
    p.questions
      .slice()
      .sort((a, b) => a.t - b.t)
      .map((q) => ({
        label: `Q${nums.get(q.id)} · ${p.index + 1}쪽${q.note ? ' · ' + q.note : ''}`,
        fn: () => {
          const pv = v.views[p.index];
          v.scroller.scrollTop = pv.el.offsetTop + q.y * pv.el.offsetHeight - 80;
        },
      })),
  );
  if (!items.length) {
    openMenu(anchor, [{ label: '올가미로 둘러서 「질문」을 누르면 표시돼요', fn: () => {} }], '질문 없음');
    return;
  }
  openMenu(anchor, items, `${v.item.name} · 질문 ${items.length}개`);
}

// ---------- blank pages ----------
function pageMenu(anchor: Element) {
  const v = activeViewer;
  const pv = v?.centerPage();
  if (!v || !pv) return;
  const items = [{ label: `${pv.index + 1}쪽 뒤에 빈 쪽 넣기`, fn: () => insertBlank(v, pv) }];
  if (pv.page.pdf === null) {
    items.push({ label: `${pv.index + 1}쪽(빈 쪽) 지우기`, fn: () => deleteBlank(v, pv) });
  } else if (v.doc.paper && v.doc.pages.length > 1) {
    items.push({ label: `${pv.index + 1}쪽 지우기`, fn: () => deleteBlank(v, pv) });
  }
  items.push({ label: '필기 데이터 내보내기 (JSON)', fn: exportJson });
  openMenu(anchor, items, `${pv.index + 1}쪽`);
}

function insertBlank(v: Viewer, after: PageView) {
  const doc = v.doc;
  const { wPt, hPt, H } = after.page;
  const page: DocPage = {
    // In a note the new page gets the note's paper (its one PDF page); elsewhere a white page.
    id: newId(), pdf: doc.paper ? 0 : null, index: 0, wPt, hPt, H,
    strokes: [], images: [], texts: [], questions: [],
  };
  const before = doc.pages.slice();
  const next = before.slice();
  next.splice(after.index + 1, 0, page);
  commitLayout(doc, before, next);
  const nv = v.views[page.index];
  if (nv) v.scroller.scrollTop = nv.el.offsetTop - 12;
  statusPos.textContent = `${page.index + 1}쪽에 빈 쪽을 넣었어요`;
}

function deleteBlank(v: Viewer, pv: PageView) {
  const doc = v.doc;
  const before = doc.pages.slice();
  commitLayout(
    doc,
    before,
    before.filter((p) => p !== pv.page),
  );
  toast(`${pv.page.pdf === null ? '빈 ' : ''}쪽을 지웠어요 · 실행취소로 되돌릴 수 있어요`);
}

// ---------- pointer routing ----------
function capture(id: number) {
  try {
    workspace.setPointerCapture(id);
  } catch {
    /* pointer already gone */
  }
}
// A quick finger tap (no scroll) on a page opens the paste menu there.
// A tap while a popup is up (selection menu, capture box, paste menu) only closes it.
let tap: { id: number; x: number; y: number; t: number; hadUi: boolean } | null = null;
let downHadUi = false;

function onPointerDown(e: PointerEvent) {
  const target = e.target as Element;
  if (target.closest('.text-editor, .q-badge')) return; // typing, or a question badge
  downHadUi = !!(selection || captureBox || pasteMenu || editing) || editEndedBy === e.pointerId;
  editEndedBy = -1;
  hidePasteMenu();
  finishEditing();
  if (active) return;
  const pane = viewers.find((v) => v.root.contains(target));
  if (pane && pane !== activeViewer) setActive(pane);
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
  if (settings.tool === 'text') {
    clearSelection();
    active = { kind: 'texttap', pointerId: e.pointerId, pv, pt: norm(e, pv.el.getBoundingClientRect()), x: e.clientX, y: e.clientY };
  } else if (settings.tool === 'lasso' && settings.lassoMode === 'rect') {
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
  else if (active.kind === 'texttap') return;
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
    if (!pv) return;
    if (settings.tool === 'text') textTap(pv, norm(e, pv.el.getBoundingClientRect()));
    else tapAt(pv, norm(e, pv.el.getBoundingClientRect()));
    return;
  }
  if (!active || e.pointerId !== active.pointerId) return;
  const g = active;
  active = null;
  if (g.kind === 'ink') endInk(g, e);
  else if (g.kind === 'erase') endErase(g);
  else if (g.kind === 'lasso') endLasso(g);
  else if (g.kind === 'rect') endRect(g);
  else if (g.kind === 'texttap') {
    if (e.type === 'pointerup' && !downHadUi && Math.hypot(e.clientX - g.x, e.clientY - g.y) < 12) textTap(g.pv, g.pt);
  } else endDrag(g);
}

workspace.addEventListener('pointerdown', onPointerDown);
workspace.addEventListener('pointermove', onPointerMove);
workspace.addEventListener('pointerup', onPointerUp);
workspace.addEventListener('pointercancel', onPointerUp);

// iPad: the Pencil must never scroll the page, and a resting palm must not scroll mid-stroke.
// Fingers keep native scrolling unless "finger writing" is on.
const blockTouch = (e: TouchEvent) => {
  const stylus = Array.from(e.touches).some((t) => (t as Touch & { touchType?: string }).touchType === 'stylus');
  if (stylus || active || (settings.finger && e.touches.length === 1)) e.preventDefault();
};
workspace.addEventListener('touchstart', blockTouch, { passive: false });
workspace.addEventListener('touchmove', blockTouch, { passive: false });
// Laptop: right-click on a page offers the paste menu too.
document.addEventListener('contextmenu', (e) => {
  e.preventDefault();
  const pv = pageAt(e.target);
  if (pv) tapAt(pv, norm(e, pv.el.getBoundingClientRect()));
});

// ---------- toolbar ----------
const TOOL_NAMES: Record<Tool, string> = { pen: '잉크펜 (필압)', ballpoint: '볼펜 (일정한 굵기)', highlighter: '형광펜', eraser: '지우개', lasso: '올가미', text: '텍스트' };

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
  if (tool === 'pen' || tool === 'ballpoint' || tool === 'highlighter' || tool === 'text') {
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
          if (tool === 'text') styleEditing({ color: c });
          return;
        }
        openPalette(b, isHl ? HL_PRESETS : PEN_PRESETS, c, (picked) => {
          colors[i] = picked;
          saveSettings();
          renderToolbar();
          if (tool === 'text') styleEditing({ color: picked });
        });
      };
      sw.append(b);
    });
    ctx.append(sw, sep());
    if (tool === 'text') {
      ctx.append(
        sizeButtons(3, settings.textSize, (i) => {
          settings.textSize = i;
          saveSettings();
          renderToolbar();
          styleEditing({ size: TEXT_SIZES[i] });
        }, ['작은 글씨', '보통 글씨', '큰 글씨']),
      );
      return;
    }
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
$('btn-split').innerHTML = icons.split;
$('btn-study').innerHTML = icons.study;
$('btn-study').onclick = () => toggleStudy();
$('btn-page').innerHTML = icons.page;
$('btn-questions').innerHTML = icons.question;
$('btn-page').onclick = (e) => pageMenu(e.currentTarget as Element);
$('btn-questions').onclick = (e) => questionList(e.currentTarget as Element);
// Any tap outside the box being typed in ends the typing (blur alone is not reliable everywhere),
// except colours/sizes, which restyle it.
document.addEventListener(
  'pointerdown',
  (e) => {
    const t = e.target as Element;
    if (editing && !t.closest('.text-editor, #tool-options, .palette')) {
      editEndedBy = e.pointerId; // this tap only closes the box; it doesn't start another
      finishEditing();
    }
  },
  true,
);
// Tapping colours/sizes while typing must not end the typing.
document.addEventListener('mousedown', (e) => {
  const t = e.target as Element;
  if (editing && t.closest('#tool-options, .palette') && !t.closest('input')) e.preventDefault();
});
$('btn-library').innerHTML = `${icons.library}<span>서재</span>`;
$('btn-undo').onclick = undo;
$('btn-redo').onclick = redo;
$('btn-zoom-in').onclick = () => activeViewer?.zoomCenter(activeViewer.zoom * 1.25);
$('btn-zoom-out').onclick = () => activeViewer?.zoomCenter(activeViewer.zoom / 1.25);
$('btn-zoom-reset').onclick = () => activeViewer?.zoomCenter(1);
$('btn-library').onclick = () => toggleDrawer();

/** 서재 while writing: the list slides in over the open PDF(s); picking one replaces the pane in use. */
function toggleDrawer() {
  if (drawerOpen()) return closeDrawer();
  if (!viewers.length) return goLibrary();
  clearSelection();
  clearCapture();
  hidePasteMenu();
  const slotOf = () => Math.max(0, activeViewer ? viewers.indexOf(activeViewer) : 0);
  openDrawer(
    {
      openIds: () => viewers.map((v) => v.item.id),
      split: () => viewers.length > 1,
      onOpen: (item) => {
        closeDrawer();
        if (viewers[slotOf()]?.item.id === item.id) return;
        openInPane(slotOf(), item);
      },
      onBeside: (item) => {
        closeDrawer();
        openInPane(viewers.length < 2 ? 1 : 1 - slotOf(), item);
      },
      onImport: (files, courseId) =>
        importFiles(files, courseId, (item) => {
          closeDrawer();
          openInPane(slotOf(), item);
        }),
      onFull: () => {
        closeDrawer();
        goLibrary();
      },
      onDragStart: showDropZones,
      onDragMove: hoverDropZones,
      onDrop: (item, x, y) => {
        dropZones.remove();
        const side = sideAt(x, y);
        if (side === null) return false;
        closeDrawer();
        openSide(item, side);
        return true;
      },
      onDragCancel: () => dropZones.remove(),
      onChanged: () => {
        for (const v of viewers) v.title.textContent = v.item.name;
        setActive(activeViewer);
      },
    },
    activeViewer?.item,
  );
}
$('btn-split').onclick = () => {
  if (viewers.length < 2) return pickFor(null);
  // Back to one pane: keep the side being worked in.
  closePane(viewers.find((v) => v !== activeViewer) ?? viewers[1]);
};
const fingerBtn = $('btn-finger');
const syncFinger = () => fingerBtn.classList.toggle('on', settings.finger);
fingerBtn.onclick = () => {
  settings.finger = !settings.finger;
  saveSettings();
  syncFinger();
  statusPos.textContent = settings.finger ? '손가락으로도 써져요 (스크롤은 두 손가락)' : '펜슬만 필기, 손가락은 스크롤';
};
syncFinger();

// Laptop: drop PDFs anywhere. In the library they go to the course on screen; while
// writing, to the course of the document in front, and the first one opens there.
window.addEventListener('dragover', (e) => e.preventDefault());
window.addEventListener('drop', (e) => {
  e.preventDefault();
  if (VIEWER) return;
  const files = Array.from(e.dataTransfer?.files ?? []);
  if (!files.length) return;
  if (libraryVisible()) {
    importFiles(files, currentCourseId(), (item) => (document.body.classList.contains('in-library') ? openInPane(0, item) : pickFor(null)));
    return;
  }
  const slot = activeViewer ? viewers.indexOf(activeViewer) : 0;
  importFiles(files, activeViewer?.item.courseId ?? null, (item) => openInPane(slot, item));
});

// Preview of what Claude will receive later: every stroke with its page and normalized position.
function exportJson() {
  const v = activeViewer;
  if (!v) return;
  const out = {
    document: v.item.name,
    coordinateSystem: 'x, y normalized to page width/height (0..1), origin top-left',
    pages: v.doc.pages
      .filter((p) => p.strokes.length || p.images.length || p.texts.length || p.questions.length)
      .map((p) => ({
        page: p.index + 1,
        pdfPage: p.pdf === null ? null : p.pdf + 1, // null = inserted blank page
        sizePt: [p.wPt, p.hPt],
        strokes: p.strokes.map((s) => ({ id: s.id, tool: s.tool, color: s.color, bbox: strokeBounds(s), points: s.points })),
        images: p.images.map((im) => ({ id: im.id, bbox: [im.x, im.y, im.w, im.h] })),
        texts: p.texts.map((t) => ({ id: t.id, bbox: [t.x, t.y, t.w, t.h], text: t.text })),
        questions: p.questions.map((q) => ({ id: q.id, bbox: [q.x, q.y, q.w, q.h], note: q.note })),
      })),
  };
  const url = URL.createObjectURL(new Blob([JSON.stringify(out, null, 1)], { type: 'application/json' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = `${v.item.name || 'notes'}.ink.json`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}

window.addEventListener('keydown', (e) => {
  if ((e.target as Element).closest?.('input, textarea, dialog')) return;
  const mod = e.ctrlKey || e.metaKey;
  const key = e.key.toLowerCase();
  if (libraryVisible()) return;
  if (drawerOpen()) {
    if (key === 'escape') closeDrawer();
    return;
  }
  if (VIEWER) return;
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

// ---------- boot ----------
/** First run with the library: put the PDF that was open before (and the sample) in 미분류. */
async function migrate() {
  addSemester(semesterName());
  const last = await kvGet<{ name: string; data: Blob }>('lastPdf');
  if (last) {
    try {
      await importPdf(await last.data.arrayBuffer(), last.name, null);
    } catch {
      /* unreadable old file: skip */
    }
  }
  try {
    const res = await fetch(asset('sample.pdf'));
    if (res.ok) await importPdf(await res.arrayBuffer(), '샘플 강의', null);
  } catch {
    /* offline: no sample */
  }
  await saveLibrary();
  if (last) await kvDel('lastPdf');
}

// ---------- offline app (service worker) ----------
let swReg: ServiceWorkerRegistration | null = null;
let reloading = false;

/** Switch to a downloaded new version, but only at a calm moment: reload restores the open panes. */
async function applyUpdate() {
  const waiting = swReg?.waiting;
  if (!waiting || active || editing) return;
  await saveAll();
  waiting.postMessage('skipWaiting');
}

function setupOffline() {
  if (!import.meta.env.PROD || !('serviceWorker' in navigator)) return;
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (reloading || !hadController) return;
    reloading = true;
    location.reload();
  });
  const hadController = !!navigator.serviceWorker.controller;
  navigator.serviceWorker
    .register('./sw.js')
    .then((reg) => {
      swReg = reg;
      if (reg.waiting) setUpdateReady(true);
      if (reg.waiting && libraryVisible()) applyUpdate();
      reg.addEventListener('updatefound', () => {
        const w = reg.installing;
        w?.addEventListener('statechange', () => {
          if (w.state === 'installed' && navigator.serviceWorker.controller) {
            setUpdateReady(true);
            toast('새 버전을 받았어요 · 서재로 가거나 앱을 다시 열면 적용돼요', 4000);
            if (libraryVisible()) applyUpdate();
          }
        });
      });
    })
    .catch((err) => console.warn('service worker', err));
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') swReg?.update().catch(() => {});
  });
}

/** The library's 「업데이트」: look for a new version now and switch to it at once. */
updateHooks.check = async () => {
  const reg = swReg;
  if (!reg) return toast(VIEWER ? '노트북 화면은 늘 최신이에요' : `버전 ${__BUILD__}`);
  if (!reg.waiting) {
    try {
      await reg.update();
    } catch {
      return toast('인터넷에 연결되면 새 버전을 확인할 수 있어요', 4000);
    }
    // Wait for a found version to finish downloading (the whole app, a few MB).
    const w = reg.installing;
    if (w)
      await new Promise<void>((done) => {
        const t = setTimeout(done, 60_000);
        w.addEventListener('statechange', () => {
          if (w.state === 'installed' || w.state === 'redundant') {
            clearTimeout(t);
            done();
          }
        });
      });
  }
  if (!reg.waiting) return toast(`최신 버전이에요 · ${__BUILD__}`);
  setUpdateReady(true);
  toast('새 버전으로 바꿔요…');
  await applyUpdate();
};

async function boot() {
  renderToolbar();
  updateUndoButtons();
  requestPersistence();
  kvSet('clipboard', null).catch(() => {}); // the copy no longer outlives the app (older versions kept it)
  mountLibrary(document.body);
  if (!(await loadLibrary())) {
    if (VIEWER) await saveLibrary(); // everything comes from the laptop's folders
    else await migrate();
  }
  await loadJobs().catch(() => null);
  setupSync({
    beforeSync: saveAll,
    openFps: () => new Set(viewers.map((v) => v.item.fp)),
    afterSync: (changed) => {
      if (!changed) return;
      refreshLibrary();
      for (const v of viewers) {
        // The library records were replaced by the merged ones (the same PDF on both sides → one entry).
        const it = itemById(v.item.id) ?? lib.items.find((i) => i.fp === v.item.fp);
        if (it) v.item = it;
        v.title.textContent = v.item.name;
      }
      setActive(activeViewer);
      saveSession();
    },
    toast,
    answersChanged,
    makeChanged,
    studyChanged: (grew, apps) => {
      // The app keeps its log in memory: reload it so it sees the merged one (and new files).
      if (studyPane && (apps || grew.includes(studyPane.id))) studyPane.frame.contentWindow?.location.reload();
    },
  });
  lendClaude((prompt, signal) => askLaptop(studyPane?.id ?? 'app', prompt, signal));
  const session = JSON.parse(localStorage.getItem('dn-session') || 'null') as {
    panes?: string[];
    study?: { id: string; hash: string };
  } | null;
  const items = (session?.panes ?? []).map(itemById).filter((i): i is Item => !!i);
  const study = session?.study && (await studyReady(session.study.id)) ? session.study : null;
  if (!items.length && !study) return goLibrary();
  for (const [slot, item] of items.slice(0, 2).entries()) await openInPane(slot, item);
  if (study) await openStudy(study.id, study.hash);
}
if (VIEWER) {
  document.body.classList.add('viewer');
  statusPos.textContent = '노트북 보기 전용 · 필기는 아이패드에서';
}
setupOffline();
boot().catch((err) => {
  statusPos.textContent = '시작하지 못했어요: ' + (err as Error).message;
});

// Keep lib referenced for debugging in the console.
(window as unknown as { dumbo: unknown }).dumbo = { lib, viewers: () => viewers, openInPane, itemById };
