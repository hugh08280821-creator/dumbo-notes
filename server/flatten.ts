// "강의 (필기).pdf": the lecture PDF with the handwriting drawn into it, page order and
// inserted blank pages included, so it opens in any PDF viewer on the laptop.
import fontkit from '@pdf-lib/fontkit';
import { existsSync, readFileSync } from 'node:fs';
import {
  concatTransformationMatrix,
  PDFDocument,
  PDFFont,
  PDFPage,
  popGraphicsState,
  pushGraphicsState,
  rgb,
  StandardFonts,
} from 'pdf-lib';
import { HIGHLIGHT_ALPHA, strokeD, UNITS, type ImageItem, type Stroke } from '../app/src/ink.ts';

interface TextItem {
  id: string;
  x: number;
  y: number;
  w: number;
  h: number;
  text: string;
  size: number;
  color: string;
  t: number;
}
/** A follow-up ("이어서 묻기") or a request for a new answer ("다시 답하기") on a question. */
export interface Ask {
  id: string;
  text: string;
  t: number;
  kind: 'follow' | 'redo';
}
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
interface SavedPage {
  s?: Stroke[];
  i?: ImageItem[];
  x?: TextItem[];
  q?: Question[];
}
/** What the app stores per PDF (doc.ts `Saved`), all versions. */
export interface InkDoc {
  v?: number;
  name?: string;
  updated?: number;
  layout?: { id: string; pdf: number | null; w: number; h: number }[];
  pages: Record<string, Stroke[] | SavedPage>;
}

export interface FlatPage {
  pdf: number | null;
  w: number;
  h: number;
  s: Stroke[];
  i: ImageItem[];
  x: TextItem[];
  q: Question[];
}

/** Pages in document order, same rules as Doc.open in the app. */
export function pagesOf(doc: InkDoc, numPages: number): FlatPage[] {
  const v3 = (doc.v ?? 1) >= 3 && doc.layout;
  const layout = v3
    ? doc.layout!.filter((l) => l.pdf === null || l.pdf < numPages)
    : Array.from({ length: numPages }, (_, i) => ({ id: 'p' + i, pdf: i, w: 0, h: 0 }));
  return layout.map((l) => {
    const raw = doc.pages?.[v3 ? l.id : String(l.pdf)];
    const sp: SavedPage = !raw ? {} : Array.isArray(raw) ? { s: raw } : raw;
    return { pdf: l.pdf, w: l.w, h: l.h, s: sp.s ?? [], i: sp.i ?? [], x: sp.x ?? [], q: sp.q ?? [] };
  });
}

export function hasInk(doc: InkDoc): boolean {
  if (doc.layout?.some((l) => l.pdf === null)) return true;
  return Object.values(doc.pages ?? {}).some((p) =>
    Array.isArray(p) ? p.length > 0 : !!(p.s?.length || p.i?.length || p.x?.length || p.q?.length),
  );
}

function color(hex: string) {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex.trim());
  const n = m ? parseInt(m[1], 16) : 0;
  return rgb(((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255);
}

const ORANGE = rgb(0.96, 0.52, 0.1);
const FONT_FILES = ['C:\\Windows\\Fonts\\malgun.ttf', '/System/Library/Fonts/AppleSDGothicNeo.ttc'];
let fontBytes: Uint8Array | null | undefined;
function koreanFont(): Uint8Array | null {
  if (fontBytes === undefined) {
    const f = FONT_FILES.find((p) => p.endsWith('.ttf') && existsSync(p));
    fontBytes = f ? new Uint8Array(readFileSync(f)) : null;
  }
  return fontBytes;
}

/** Display box of a page (after /Rotate) and the matrix from that box (origin bottom-left) to PDF space. */
function geometry(page: PDFPage) {
  const { x: cx, y: cy, width: bw, height: bh } = page.getCropBox();
  const rot = (((page.getRotation().angle % 360) + 360) % 360) as 0 | 90 | 180 | 270;
  const W = rot % 180 ? bh : bw;
  const H = rot % 180 ? bw : bh;
  const m: [number, number, number, number, number, number] =
    rot === 90
      ? [0, 1, -1, 0, cx + bw, cy]
      : rot === 180
        ? [-1, 0, 0, -1, cx + bw, cy + bh]
        : rot === 270
          ? [0, -1, 1, 0, cx, cy + bh]
          : [1, 0, 0, 1, cx, cy];
  return { W, H, m };
}

/**
 * pdf-lib misreads the repeated smooth-curve ("T x,y x,y …") paths the app makes, so spell
 * each one out as a plain quadratic curve with its reflected control point.
 */
export function explicitQ(d: string): string {
  const tok = d.match(/[MQTZ]|-?\d*\.?\d+(?:e-?\d+)?/gi) ?? [];
  let out = '';
  let cmd = '';
  let cx = 0, cy = 0; // current point
  let qx = 0, qy = 0; // last control point
  for (let i = 0; i < tok.length; ) {
    const t = tok[i];
    if (/^[MQTZ]$/i.test(t)) {
      cmd = t.toUpperCase();
      i++;
      if (cmd === 'Z') out += 'Z';
      continue;
    }
    const n = (k: number) => Number(tok[i + k]);
    if (cmd === 'M') {
      cx = qx = n(0);
      cy = qy = n(1);
      out += `M${cx},${cy}`;
      i += 2;
    } else if (cmd === 'Q') {
      qx = n(0);
      qy = n(1);
      cx = n(2);
      cy = n(3);
      out += `Q${qx},${qy} ${cx},${cy}`;
      i += 4;
    } else if (cmd === 'T') {
      qx = 2 * cx - qx;
      qy = 2 * cy - qy;
      cx = n(0);
      cy = n(1);
      out += `Q${qx.toFixed(2)},${qy.toFixed(2)} ${cx},${cy}`;
      i += 2;
    } else i++;
  }
  return out;
}

function wrap(text: string, font: PDFFont, fs: number, maxW: number): string[] {
  const lines: string[] = [];
  for (const para of text.split('\n')) {
    let cur = '';
    for (const ch of Array.from(para)) {
      if (cur && font.widthOfTextAtSize(cur + ch, fs) > maxW) {
        lines.push(cur);
        cur = ch.trimStart();
      } else cur += ch;
    }
    lines.push(cur);
  }
  return lines;
}

/** Characters the font can't encode would make pdf-lib throw; drop them instead. */
function encodable(font: PDFFont, s: string) {
  try {
    font.encodeText(s);
    return s;
  } catch {
    return Array.from(s)
      .filter((ch) => {
        try {
          font.encodeText(ch);
          return true;
        } catch {
          return false;
        }
      })
      .join('');
  }
}

export async function flatten(
  pdfBytes: Uint8Array,
  doc: InkDoc,
  image: (key: string) => Promise<Uint8Array | null>,
): Promise<Uint8Array> {
  const src = await PDFDocument.load(pdfBytes, { ignoreEncryption: true, updateMetadata: false });
  const out = await PDFDocument.create();
  out.registerFontkit(fontkit);
  const pages = pagesOf(doc, src.getPageCount());
  // A note uses its one PDF page (the paper) again and again. One copyPages call would hand back the
  // same page object for a repeat, and ink drawn on one would show on all: copy repeats one by one.
  const wanted = pages.filter((p) => p.pdf !== null).map((p) => p.pdf!);
  const seen = new Set<number>();
  const firsts = wanted.filter((n) => !seen.has(n) && !!seen.add(n));
  const once = await out.copyPages(src, firsts);
  const byFirst = new Map(firsts.map((n, i) => [n, once[i]]));
  const copied: typeof once = [];
  for (const n of wanted) {
    const c = byFirst.get(n);
    if (c) {
      copied.push(c);
      byFirst.delete(n);
    } else copied.push((await out.copyPages(src, [n]))[0]);
  }

  const needsFont = pages.some((p) => p.x.length || p.q.length);
  let font: PDFFont | null = null;
  if (needsFont) {
    const kf = koreanFont();
    font = kf ? await out.embedFont(kf, { subset: true }) : await out.embedFont(StandardFonts.Helvetica);
  }
  const imgCache = new Map<string, Awaited<ReturnType<PDFDocument['embedPng']>> | null>();
  const embed = async (key: string) => {
    if (imgCache.has(key)) return imgCache.get(key)!;
    let img = null;
    const b = await image(key);
    if (b && b[0] === 0x89 && b[1] === 0x50) img = await out.embedPng(b);
    else if (b && b[0] === 0xff && b[1] === 0xd8) img = await out.embedJpg(b);
    imgCache.set(key, img);
    return img;
  };

  // Question numbers: page order, then time (same as the app).
  let qn = 0;
  let k = 0;
  for (const p of pages) {
    const page = p.pdf === null ? out.addPage([p.w || 595, p.h || 842]) : out.addPage(copied[k++]);
    const empty = !p.s.length && !p.i.length && !p.x.length && !p.q.length;
    if (empty) continue;
    const { W, H, m } = geometry(page);
    page.pushOperators(pushGraphicsState(), concatTransformationMatrix(...m));
    const Hu = (UNITS * H) / W; // ink box height in UNITS

    for (const im of p.i) {
      const img = await embed(im.blob);
      if (img) page.drawImage(img, { x: im.x * W, y: H - (im.y + im.h) * H, width: im.w * W, height: im.h * H });
    }
    const ink = (s: Stroke) => {
      const d = explicitQ(strokeD(s, Hu));
      if (!d) return;
      page.drawSvgPath(d, {
        x: 0,
        y: H,
        scale: W / UNITS,
        color: color(s.color),
        opacity: s.tool === 'highlighter' ? HIGHLIGHT_ALPHA : 1,
        borderWidth: 0,
      });
    };
    p.s.filter((s) => s.tool === 'highlighter').forEach(ink);
    p.s.filter((s) => s.tool !== 'highlighter').forEach(ink);

    if (font) {
      for (const tx of p.x) {
        const fs = tx.size * W;
        const pad = fs * 0.15;
        const asc = font.heightAtSize(fs, { descender: false });
        const lines = wrap(encodable(font, tx.text), font, fs, tx.w * W - pad * 2);
        lines.forEach((line, i) => {
          if (!line) return;
          page.drawText(line, {
            x: tx.x * W + pad,
            y: H - (tx.y * H + pad + i * fs * 1.3 + fs * 0.15 + asc),
            size: fs,
            font: font!,
            color: color(tx.color),
          });
        });
      }
      for (const q of p.q.slice().sort((a, b) => a.t - b.t)) {
        qn++;
        const x = q.x * W;
        const y = H - (q.y + q.h) * H;
        page.drawRectangle({
          x,
          y,
          width: q.w * W,
          height: q.h * H,
          color: ORANGE,
          opacity: 0.06,
          borderColor: ORANGE,
          borderOpacity: 0.9,
          borderWidth: 1,
          borderDashArray: [4, 3],
        });
        const fs = Math.max(7, Math.min(11, W * 0.012));
        const label = encodable(font, q.note ? `Q${qn} · ${q.note}` : `Q${qn}`);
        const tw = font.widthOfTextAtSize(label, fs);
        const lw = Math.min(tw, W - x - 8);
        const top = H - q.y * H;
        const ly = Math.min(H - fs * 1.6, top + 2);
        page.drawRectangle({ x, y: ly, width: lw + fs, height: fs * 1.5, color: ORANGE });
        page.drawText(lw < tw ? wrap(label, font, fs, lw)[0] : label, {
          x: x + fs / 2,
          y: ly + fs * 0.4,
          size: fs,
          font,
          color: rgb(1, 1, 1),
        });
      }
    }
    page.pushOperators(popGraphicsState());
  }
  return out.save();
}
