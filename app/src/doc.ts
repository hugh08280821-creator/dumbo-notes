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

export interface DocPage {
  index: number;
  wPt: number;
  hPt: number;
  H: number; // ink box height in UNITS
  strokes: Stroke[];
  images: ImageItem[];
}

/** Undo works on whole-page snapshots: simple and right for every kind of edit. */
export interface Snap {
  strokes: Stroke[];
  images: ImageItem[];
}
export interface Op {
  changes: { page: number; before: Snap; after: Snap }[];
}

type Saved = { pages: Record<number, Stroke[] | { s: Stroke[]; i: ImageItem[] }> };

export class Doc {
  undo: Op[] = [];
  redo: Op[] = [];
  users = 0;
  thumbStale = false;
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
    // v1 saved a bare stroke list per page; v2 saves { s: strokes, i: images }.
    const saved = await kvGet<Saved>(key);
    const sizes = await Promise.all(
      Array.from({ length: pdf.numPages }, async (_, i) => {
        const vp = (await doc.getPage(i)).getViewport({ scale: 1 });
        return [vp.width, vp.height];
      }),
    );
    doc.pages = sizes.map(([wPt, hPt], index) => {
      const p = saved?.pages?.[index];
      const sp = !p ? { s: [], i: [] } : Array.isArray(p) ? { s: p, i: [] } : { s: p.s ?? [], i: p.i ?? [] };
      return { index, wPt, hPt, H: (UNITS * hPt) / wPt, strokes: sp.s, images: sp.i };
    });
    return doc;
  }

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
    const data: Record<number, { s: Stroke[]; i: ImageItem[] }> = {};
    for (const p of this.pages) if (p.strokes.length || p.images.length) data[p.index] = { s: p.strokes, i: p.images };
    this.saving = kvSet(this.key, { v: 2, name: this.name, updated: Date.now(), pages: data })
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
  const page = await doc.getPage(index);
  const scale = Math.min(6, longSide / Math.max(w * pg.wPt, h * pg.hPt)); // px per pt
  const W = Math.max(1, Math.round(w * pg.wPt * scale));
  const Hpx = Math.max(1, Math.round(h * pg.hPt * scale));
  const ox = x * pg.wPt * scale;
  const oy = y * pg.hPt * scale;
  const canvas = document.createElement('canvas');
  canvas.width = W;
  canvas.height = Hpx;
  await page.render({ canvas, viewport: page.getViewport({ scale }), transform: [1, 0, 0, 1, -ox, -oy], background: '#ffffff' }).promise;
  const ctx = canvas.getContext('2d')!;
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
  const blob = await new Promise<Blob>((res, rej) =>
    canvas.toBlob((b) => (b ? res(b) : rej(new Error('이미지 생성 실패'))), type, quality),
  );
  canvas.width = canvas.height = 0;
  return blob;
}
