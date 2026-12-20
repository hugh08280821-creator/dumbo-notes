// One opened PDF with its handwriting. Shared by every pane that shows it, so the same
// PDF can be open twice (side by side) and both panes stay in step.
import * as pdfjs from 'pdfjs-dist/legacy/build/pdf.mjs';
import workerUrl from 'pdfjs-dist/legacy/build/pdf.worker.min.mjs?url';
import type { PDFDocumentProxy, PDFPageProxy } from 'pdfjs-dist/legacy/build/pdf.mjs';
import { HIGHLIGHT_ALPHA, strokeD, UNITS, type ImageItem, type Stroke } from './ink';
import { imageBlob } from './images';
import { kvGet, kvSet } from './store';

pdfjs.GlobalWorkerOptions.workerSrc = workerUrl;
export const asset = (p: string) => new URL(import.meta.env.BASE_URL + p, location.href).href;

export function loadPdf(data: ArrayBuffer) {
  return pdfjs.getDocument({
    data: new Uint8Array(data.slice(0)), // pdf.js takes ownership of the buffer it gets
    cMapUrl: asset('pdfjs/cmaps/'),
    cMapPacked: true,
    standardFontDataUrl: asset('pdfjs/standard_fonts/'),
    wasmUrl: asset('pdfjs/wasm/'),
    iccUrl: asset('pdfjs/iccs/'),
  });
}

/** Typed text placed on a page. Position, width and font size are fractions of the page width/height. */
export interface TextItem {
  id: string;
  x: number;
  y: number;
  w: number;
  h: number; // measured when editing ends
  text: string;
  size: number; // font size as a fraction of page width
  color: string;
  t: number;
}

/** A follow-up ("이어서 묻기") or a request for a new answer ("다시 답하기"). */
export interface Ask {
  id: string;
  text: string;
  t: number;
  kind: 'follow' | 'redo';
}

/** A region marked "질문" for Claude, with an optional memo; answers come from the laptop (answers.ts). */
export interface Question {
  id: string;
  x: number;
  y: number;
  w: number;
  h: number;
  note: string;
  t: number;
  asks?: Ask[];
  resolved?: boolean;
}

export interface DocPage {
  id: string; // stable: PDF pages are "p<n>", inserted blank pages get a random id
  pdf: number | null; // 0-based PDF page, or null for a blank page
  index: number; // position in the document right now
  wPt: number;
  hPt: number;
  H: number; // ink box height in UNITS
  strokes: Stroke[];
  images: ImageItem[];
  texts: TextItem[];
  questions: Question[];
}

/** Undo works on whole-page snapshots: simple and right for every kind of edit. */
export interface Snap {
  strokes: Stroke[];
  images: ImageItem[];
  texts: TextItem[];
  questions: Question[];
}
export interface Op {
  changes?: { page: DocPage; before: Snap; after: Snap }[];
  layout?: { before: DocPage[]; after: DocPage[] }; // pages inserted or removed
}

export const snapOf = (p: DocPage): Snap => ({
  strokes: p.strokes.slice(),
  images: p.images.slice(),
  texts: p.texts.slice(),
  questions: p.questions.slice(),
});

interface SavedPage {
  s?: Stroke[];
  i?: ImageItem[];
  x?: TextItem[];
  q?: Question[];
}
type Saved = {
  v?: number;
  layout?: { id: string; pdf: number | null; w: number; h: number }[];
  // v1: index → strokes, v2: index → {s, i}, v3: page id → {s, i, x, q}
  pages: Record<string, Stroke[] | SavedPage>;
};

export class Doc {
  undo: Op[] = [];
  redo: Op[] = [];
  users = 0;
  thumbStale = false;
  paper: string | null = null; // a note made in the app (notepdf.ts): its paper; null for a lecture PDF
  private dirty = false;
  private saving: Promise<void> | null = null;
  private pageCache = new Map<number, Promise<PDFPageProxy>>();
  static status: (text: string) => void = () => {};

  private constructor(
    public id: string,
    public name: string,
    public key: string,
    public pdf: PDFDocumentProxy,
    private task: ReturnType<typeof loadPdf>,
    public pages: DocPage[] = [],
  ) {}

  static async open(id: string, name: string, data: ArrayBuffer): Promise<Doc> {
    const task = loadPdf(data);
    const pdf = await task.promise;
    const key = 'ink:' + (pdf.fingerprints[0] ?? id);
    const doc = new Doc(id, name, key, pdf, task);
    const meta = (await pdf.getMetadata().catch(() => null)) as { info?: { Custom?: Map<string, unknown> | Record<string, unknown> } } | null;
    const custom = meta?.info?.Custom;
    const paper = custom instanceof Map ? custom.get('DumboPaper') : custom?.DumboPaper; // a Map in pdf.js 6
    doc.paper = typeof paper === 'string' ? paper : null;
    const saved = await kvGet<Saved>(key);
    const sizes = await Promise.all(
      Array.from({ length: pdf.numPages }, async (_, i) => {
        const vp = (await doc.getPage(i)).getViewport({ scale: 1 });
        return [vp.width, vp.height];
      }),
    );
    // Older saves were keyed by page number and had no inserted pages.
    const v3 = (saved?.v ?? 1) >= 3 && saved?.layout;
    const layout = v3
      ? saved!.layout!.filter((l) => l.pdf === null || l.pdf < pdf.numPages)
      : sizes.map((_, i) => ({ id: 'p' + i, pdf: i, w: 0, h: 0 }));
    doc.pages = layout.map((l, index) => {
      const raw = saved?.pages?.[v3 ? l.id : String(l.pdf)];
      const sp: SavedPage = !raw ? {} : Array.isArray(raw) ? { s: raw } : raw;
      const [wPt, hPt] = l.pdf === null ? [l.w, l.h] : sizes[l.pdf];
      return {
        id: l.id, pdf: l.pdf, index, wPt, hPt, H: (UNITS * hPt) / wPt,
        strokes: sp.s ?? [], images: sp.i ?? [], texts: sp.x ?? [], questions: sp.q ?? [],
      };
    });
    return doc;
  }

  /** After pages were inserted or removed. */
  reindex() {
    this.pages.forEach((p, i) => (p.index = i));
  }

  /** PDF page by 0-based PDF page number (not document position: blank pages have none). */
  getPage(i: number) {
    let p = this.pageCache.get(i);
    if (!p) {
      p = this.pdf.getPage(i + 1);
      this.pageCache.set(i, p);
    }
    return p;
  }

  get strokeCount() {
    return this.pages.reduce((n, p) => n + p.strokes.length, 0);
  }

  /** Saved right after every change, one write in flight at a time. */
  changed() {
    this.dirty = true;
    this.thumbStale = true;
    Doc.status('저장 중…');
    this.save();
  }

  save(): Promise<void> {
    if (this.saving) return this.saving;
    if (!this.dirty) return Promise.resolve();
    this.dirty = false;
    const data: Record<string, SavedPage> = {};
    for (const p of this.pages) {
      if (p.strokes.length || p.images.length || p.texts.length || p.questions.length) {
        data[p.id] = { s: p.strokes, i: p.images, x: p.texts, q: p.questions };
      }
    }
    const layout = this.pages.map((p) => ({ id: p.id, pdf: p.pdf, w: p.wPt, h: p.hPt }));
    this.saving = kvSet(this.key, { v: 3, name: this.name, updated: Date.now(), layout, pages: data })
      .then(() => Doc.status('이 기기에 저장됨'))
      .catch((err: Error) => {
        this.dirty = true;
        Doc.status('저장 실패: ' + err.message);
      })
      .finally(() => {
        this.saving = null;
        if (this.dirty) this.save();
      });
    return this.saving;
  }

  async close() {
    await this.save();
    await this.task.destroy();
  }
}

/**
 * Render a region of a page (PDF + pictures + ink) to an image, `longSide` px on its
 * longest side. Used for the rectangle capture and for library thumbnails.
 */
export async function renderRegion(
  doc: Doc,
  index: number,
  [x, y, w, h]: number[],
  longSide = 2200,
  type = 'image/png',
  quality?: number,
): Promise<Blob> {
  const pg = doc.pages[index];
  const scale = Math.min(6, longSide / Math.max(w * pg.wPt, h * pg.hPt)); // px per pt
  const W = Math.max(1, Math.round(w * pg.wPt * scale));
  const Hpx = Math.max(1, Math.round(h * pg.hPt * scale));
  const ox = x * pg.wPt * scale;
  const oy = y * pg.hPt * scale;
  const canvas = document.createElement('canvas');
  canvas.width = W;
  canvas.height = Hpx;
  const ctx = canvas.getContext('2d')!;
  if (pg.pdf === null) {
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, W, Hpx);
  } else {
    const page = await doc.getPage(pg.pdf);
    await page.render({ canvas, viewport: page.getViewport({ scale }), transform: [1, 0, 0, 1, -ox, -oy], background: '#ffffff' }).promise;
  }
  for (const im of pg.images) {
    const b = await imageBlob(im.blob);
    if (!b) continue;
    const bmp = await createImageBitmap(b);
    ctx.drawImage(bmp, im.x * pg.wPt * scale - ox, im.y * pg.hPt * scale - oy, im.w * pg.wPt * scale, im.h * pg.hPt * scale);
    bmp.close();
  }
  const f = (pg.wPt * scale) / UNITS; // px per ink unit
  const paint = (c: CanvasRenderingContext2D, tool: (s: Stroke) => boolean) => {
    c.setTransform(f, 0, 0, f, -ox, -oy);
    for (const s of pg.strokes) {
      if (!tool(s)) continue;
      c.fillStyle = s.color;
      c.fill(new Path2D(strokeD(s, pg.H)));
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
  const pw = pg.wPt * scale;
  for (const tx of pg.texts) drawText(ctx, tx, pw, tx.x * pw - ox, tx.y * pg.hPt * scale - oy);
  const blob = await new Promise<Blob>((res, rej) =>
    canvas.toBlob((b) => (b ? res(b) : rej(new Error('이미지 생성 실패'))), type, quality),
  );
  canvas.width = canvas.height = 0;
  return blob;
}

export const TEXT_FONT = "-apple-system, BlinkMacSystemFont, 'Apple SD Gothic Neo', 'Malgun Gothic', 'Segoe UI', sans-serif";
export const TEXT_LINE = 1.3;
export const TEXT_PAD = 0.15; // padding in em, same as on screen

/** Paint a text box the way it looks on screen (wrapped to its width). */
function drawText(ctx: CanvasRenderingContext2D, tx: TextItem, pw: number, x: number, y: number) {
  const fs = tx.size * pw;
  const pad = fs * TEXT_PAD;
  const maxW = tx.w * pw - pad * 2;
  ctx.font = `${fs}px ${TEXT_FONT}`;
  ctx.fillStyle = tx.color;
  ctx.textBaseline = 'top';
  let line = 0;
  for (const para of tx.text.split('\n')) {
    let cur = '';
    for (const ch of Array.from(para)) {
      if (cur && ctx.measureText(cur + ch).width > maxW) {
        ctx.fillText(cur, x + pad, y + pad + line * fs * TEXT_LINE + fs * (TEXT_LINE - 1) / 2);
        line++;
        cur = ch.trimStart();
      } else cur += ch;
    }
    ctx.fillText(cur, x + pad, y + pad + line * fs * TEXT_LINE + fs * (TEXT_LINE - 1) / 2);
    line++;
  }
}
