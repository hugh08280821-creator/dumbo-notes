// Claude's answers to the marked questions (M3). The laptop makes them; they come here on sync
// and are kept per PDF in IndexedDB as `ans:<fp>`. The questions themselves (and follow-ups,
// "다시 답하기", 해결됨) live in the handwriting document, which this device owns.
import katex from 'katex';
import 'katex/dist/katex.min.css';
import type { Question } from './doc';
import { kvGet, kvSet } from './store';

export interface Answer {
  a: string; // markdown, math as $…$ / $$…$$
  t: number;
  by: 'auto' | 'laptop';
}
export interface AnswerDoc {
  fp: string;
  updated: number;
  answers: Record<string, Answer>;
  seen?: number; // the laptop's change time when we took it
}

const cache = new Map<string, AnswerDoc | null>();

export async function loadAnswers(fp: string): Promise<AnswerDoc | null> {
  if (!cache.has(fp)) cache.set(fp, (await kvGet<AnswerDoc>('ans:' + fp)) ?? null);
  return cache.get(fp)!;
}
export const answersNow = (fp: string | undefined) => (fp ? (cache.get(fp) ?? null) : null);

export async function putAnswers(doc: AnswerDoc) {
  cache.set(doc.fp, doc);
  await kvSet('ans:' + doc.fp, doc);
}

// ---------- a question's thread ----------
export interface Turn {
  id: string;
  kind: 'first' | 'follow' | 'redo';
  text: string;
  answer: Answer | null;
}

export function thread(q: Question, ans: AnswerDoc | null): Turn[] {
  const asks = [{ id: q.id, kind: 'first' as const, text: q.note }, ...(q.asks ?? [])];
  return asks.map((a) => ({ id: a.id, kind: a.kind, text: a.text, answer: ans?.answers[a.id] ?? null }));
}

/** 'answered': the latest ask has its answer; 'waiting': the laptop still owes one. */
export function questionState(q: Question, ans: AnswerDoc | null): 'answered' | 'waiting' {
  const t = thread(q, ans);
  return t[t.length - 1].answer ? 'answered' : 'waiting';
}

// ---------- markdown + math → HTML ----------
const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);

function inline(s: string) {
  return esc(s)
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>')
    .replace(/(^|[^*])\*([^*\s][^*]*)\*/g, '$1<i>$2</i>');
}

export function renderMarkdown(src: string): string {
  // Math first, so markdown never touches it.
  const math: string[] = [];
  const keep = (tex: string, display: boolean) => {
    math.push(katex.renderToString(tex.trim(), { throwOnError: false, displayMode: display, output: 'html' }));
    return `\u0000${math.length - 1}\u0000`;
  };
  let s = src
    .replace(/\$\$([\s\S]+?)\$\$/g, (_, t) => keep(t, true))
    .replace(/\\\[([\s\S]+?)\\\]/g, (_, t) => keep(t, true))
    .replace(/\\\(([\s\S]+?)\\\)/g, (_, t) => keep(t, false))
    .replace(/(^|[^\\$])\$([^$\n]+?)\$/g, (_, pre, t) => pre + keep(t, false));
  const out: string[] = [];
  let list: 'ul' | 'ol' | null = null;
  let para: string[] = [];
  let code: string[] | null = null;
  let table: string[][] | null = null;
  const cells = (l: string) => l.trim().replace(/^\||\|$/g, '').split('|').map((c) => c.trim());
  const flushTable = () => {
    if (!table) return;
    const [head, ...rows] = table;
    out.push(
      `<div class="qa-table"><table><thead><tr>${head.map((c) => `<th>${inline(c)}</th>`).join('')}</tr></thead><tbody>` +
        rows.map((r) => `<tr>${r.map((c) => `<td>${inline(c)}</td>`).join('')}</tr>`).join('') +
        '</tbody></table></div>',
    );
    table = null;
  };
  const flushPara = () => {
    if (para.length) out.push(`<p>${para.map(inline).join('<br>')}</p>`);
    para = [];
  };
  const closeList = () => {
    if (list) out.push(`</${list}>`);
    list = null;
  };
  for (const line of s.split(/\r?\n/)) {
    if (code) {
      if (/^```/.test(line)) {
        out.push(`<pre>${esc(code.join('\n'))}</pre>`);
        code = null;
      } else code.push(line);
      continue;
    }
    if (/^```/.test(line)) {
      flushPara();
      closeList();
      code = [];
      continue;
    }
    if (/^\s*\|.*\|\s*$/.test(line)) {
      flushPara();
      closeList();
      if (!/^[\s|:-]+$/.test(line)) (table ??= []).push(cells(line)); // skip the |---| row
      continue;
    }
    flushTable();
    const h = line.match(/^#{1,6}\s+(.*)$/);
    const ul = line.match(/^\s*[-*•]\s+(.*)$/);
    const ol = line.match(/^\s*\d+[.)]\s+(.*)$/);
    if (h) {
      flushPara();
      closeList();
      out.push(`<h4>${inline(h[1])}</h4>`);
    } else if (ul || ol) {
      flushPara();
      const kind = ul ? 'ul' : 'ol';
      if (list !== kind) {
        closeList();
        out.push(`<${kind}>`);
        list = kind;
      }
      out.push(`<li>${inline((ul ?? ol)![1])}</li>`);
    } else if (!line.trim()) {
      flushPara();
      closeList();
    } else {
      closeList();
      para.push(line);
    }
  }
  if (code) out.push(`<pre>${esc(code.join('\n'))}</pre>`);
  flushTable();
  flushPara();
  closeList();
  s = out.join('');
  return s.replace(/\u0000(\d+)\u0000/g, (_, i) => math[Number(i)]);
}

// ---------- plain text, for pasting an answer onto the page as a text box ----------
const SYMBOLS: Record<string, string> = {
  alpha: 'α', beta: 'β', gamma: 'γ', delta: 'δ', epsilon: 'ε', varepsilon: 'ε', zeta: 'ζ', eta: 'η', theta: 'θ',
  lambda: 'λ', mu: 'μ', nu: 'ν', xi: 'ξ', pi: 'π', rho: 'ρ', sigma: 'σ', tau: 'τ', phi: 'φ', varphi: 'φ',
  chi: 'χ', psi: 'ψ', omega: 'ω', Gamma: 'Γ', Delta: 'Δ', Theta: 'Θ', Lambda: 'Λ', Pi: 'Π', Sigma: 'Σ',
  Phi: 'Φ', Psi: 'Ψ', Omega: 'Ω', cdot: '·', times: '×', div: '÷', pm: '±', mp: '∓', le: '≤', leq: '≤',
  ge: '≥', geq: '≥', ne: '≠', neq: '≠', approx: '≈', ll: '≪', gg: '≫', sim: '∼', equiv: '≡', propto: '∝', infty: '∞', to: '→',
  rightarrow: '→', leftarrow: '←', Rightarrow: '⇒', Leftrightarrow: '⇔', partial: '∂', nabla: '∇',
  sum: 'Σ', prod: 'Π', int: '∫', oint: '∮', circ: '°', degree: '°', ldots: '…', cdots: '⋯', in: '∈',
  forall: '∀', exists: '∃', angle: '∠', perp: '⊥', parallel: '∥', hbar: 'ħ', ell: 'ℓ',
};
const SUP: Record<string, string> = { '0': '⁰', '1': '¹', '2': '²', '3': '³', '4': '⁴', '5': '⁵', '6': '⁶', '7': '⁷', '8': '⁸', '9': '⁹', '+': '⁺', '-': '⁻', n: 'ⁿ', '(': '⁽', ')': '⁾' };

const sup = (t: string) => ([...t].every((c) => SUP[c]) ? [...t].map((c) => SUP[c]).join('') : `^(${t})`);

function texToText(tex: string): string {
  let s = tex;
  for (let i = 0; i < 4; i++) {
    s = s
      // innermost braces first: sub/superscripts, then the commands around them
      .replace(/_\{([^{}]*)\}/g, (_, t) => (/^\w+$/.test(t) ? `_${t}` : `_(${t})`))
      .replace(/\^\{([^{}]*)\}/g, (_, t) => sup(t))
      .replace(/\\frac\s*\{([^{}]*)\}\s*\{([^{}]*)\}/g, (_, a, b) => `${a.length > 1 ? `(${a})` : a}/${b.length > 1 ? `(${b})` : b}`)
      .replace(/\\sqrt\s*\{([^{}]*)\}/g, '√($1)')
      .replace(/\\(?:text|mathrm|mathbf|mathit|operatorname|bar|hat|vec|overline)\s*\{([^{}]*)\}/g, '$1');
  }
  s = s
    .replace(/\\left|\\right|\\,|\\;|\\!|\\quad|\\qquad/g, ' ')
    .replace(/\\([A-Za-z]+)/g, (m, w) => SYMBOLS[w] ?? w)
    .replace(/\^(\w)/g, (_, t) => sup(t))
    .replace(/[{}]/g, '')
    .replace(/\s+/g, ' ');
  return s.trim();
}

export function plainText(md: string): string {
  return md
    .replace(/\$\$([\s\S]+?)\$\$/g, (_, t) => `\n${texToText(t)}\n`)
    .replace(/\$([^$\n]+?)\$/g, (_, t) => texToText(t))
    .replace(/^```.*$/gm, '')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/^\s*[-*]\s+/gm, '• ')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}
