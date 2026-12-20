// New notes: a one-page A4 PDF made here, with the paper pattern drawn into it. Pages added later
// reuse that page as their background (DocPage.pdf = 0), so the pattern shows on screen, in
// thumbnails and in the laptop's 「(필기).pdf」 alike. The paper is recorded in the PDF's Info
// (/DumboPaper), which is how a document knows it is a note.
export type Paper = 'plain' | 'lined' | 'grid' | 'dot';

export const PAPERS: { id: Paper; label: string }[] = [
  { id: 'plain', label: '무지' },
  { id: 'lined', label: '줄' },
  { id: 'grid', label: '모눈' },
  { id: 'dot', label: '점' },
];

const W = 595.28; // A4 portrait, points
const H = 841.89;
const MM5 = 14.173; // 5 mm
const f = (n: number) => n.toFixed(2);

function pattern(paper: Paper): string {
  const out: string[] = [];
  if (paper === 'lined') {
    out.push('0.72 0.79 0.90 RG 0.6 w');
    for (let y = H - 86; y > 40; y -= 26) out.push(`36 ${f(y)} m ${f(W - 36)} ${f(y)} l`);
    out.push('S');
  } else if (paper === 'grid') {
    out.push('0.83 0.87 0.93 RG 0.45 w');
    const x0 = (W % MM5) / 2;
    const y0 = (H % MM5) / 2;
    for (let x = x0; x <= W; x += MM5) out.push(`${f(x)} 0 m ${f(x)} ${f(H)} l`);
    for (let y = y0; y <= H; y += MM5) out.push(`0 ${f(y)} m ${f(W)} ${f(y)} l`);
    out.push('S');
  } else if (paper === 'dot') {
    out.push('0.62 0.67 0.75 rg');
    const x0 = (W % MM5) / 2;
    const y0 = (H % MM5) / 2;
    for (let x = x0 + MM5; x < W - 4; x += MM5)
      for (let y = y0 + MM5; y < H - 4; y += MM5) out.push(`${f(x - 0.65)} ${f(y - 0.65)} 1.3 1.3 re`);
    out.push('f');
  }
  return out.join('\n');
}

const hex = (bytes: Uint8Array) => Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');

/** The bytes of a new note's PDF. Each one gets its own /ID, so its fingerprint (and ink) is its own. */
export function makeNotePdf(paper: Paper): Uint8Array {
  const content = pattern(paper);
  const d = new Date();
  const p2 = (n: number) => String(n).padStart(2, '0');
  const date = `D:${d.getFullYear()}${p2(d.getMonth() + 1)}${p2(d.getDate())}${p2(d.getHours())}${p2(d.getMinutes())}${p2(d.getSeconds())}`;
  const objs = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${f(W)} ${f(H)}] /Contents 4 0 R /Resources << >> >>`,
    `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
    `<< /Creator (Dumbo Notes) /Producer (Dumbo Notes) /DumboPaper (${paper}) /CreationDate (${date}) >>`,
  ];
  let pdf = '%PDF-1.4\n';
  const offsets: number[] = [];
  objs.forEach((o, i) => {
    offsets.push(pdf.length);
    pdf += `${i + 1} 0 obj\n${o}\nendobj\n`;
  });
  const xref = pdf.length;
  pdf += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
  for (const o of offsets) pdf += `${String(o).padStart(10, '0')} 00000 n \n`;
  const id = hex(crypto.getRandomValues(new Uint8Array(16)));
  pdf += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R /Info 5 0 R /ID [<${id}> <${id}>] >>\nstartxref\n${xref}\n%%EOF\n`;
  return new TextEncoder().encode(pdf); // all ASCII: offsets above are byte offsets
}
