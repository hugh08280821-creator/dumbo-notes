// Answers to the questions marked on the iPad (M3).
//
// A question is a region the student boxed on a page, with an optional memo; later they can add
// follow-ups ("이어서 묻기") or ask for a new answer ("다시 답하기"). Each of those is an "ask"; the
// first ask of a question has the question's own id. The iPad owns the questions (they travel in
// the ink document); this laptop owns the answers, kept per PDF in ~/.dumbo-notes/answers/<fp>.json
// and sent to the devices on sync.
//
// Answers are made two ways:
//   * by itself: after a sync brings new asks, the server runs Claude Code headless (`claude -p`),
//     one ask at a time, with a picture of the page and the lecture's material;
//   * by hand: in a Claude Code session on this laptop ("질문 답해줘"), through qa-cli.ts.
import { execFile, spawn } from 'node:child_process';
import { existsSync, readdirSync, statSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { HOME, log } from './config.ts';
import { pagesOf, type InkDoc } from './flatten.ts';
import type { Store } from './store.ts';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const ANS_DIR = path.join(HOME, 'answers');
export const WORK_DIR = path.join(HOME, 'qa-work');
const RETRY_AFTER = 15 * 60_000;
const LOGIN_PAUSE = 30 * 60_000;
const TIME_LIMIT = 8 * 60_000;

export interface Answer {
  a: string; // markdown, math as $…$
  t: number;
  by: 'auto' | 'laptop';
}
export interface AnswerDoc {
  fp: string;
  updated: number;
  answers: Record<string, Answer>;
}

export interface Pending {
  askId: string;
  itemId: string;
  fp: string;
  qid: string;
  qn: number; // Q number as the app shows it
  page: number; // 0-based page in the note (inserted blank pages count)
  pdfPage: number | null; // 0-based page of the lecture PDF, null for a blank page
  box: [number, number, number, number];
  kind: 'first' | 'follow' | 'redo';
  text: string; // what the student wrote for this ask ('' = only the boxed area)
  history: { q: string; a: string }[]; // earlier asks of the same question and their answers
}

const safeFp = (fp: string) => /^[\w-]{1,128}$/.test(fp);

// ---------- answer files ----------
const updatedCache = new Map<string, number>();

export async function readAnswers(fp: string): Promise<AnswerDoc> {
  const empty = { fp, updated: 0, answers: {} };
  if (!safeFp(fp)) return empty;
  try {
    return JSON.parse(await fs.readFile(path.join(ANS_DIR, fp + '.json'), 'utf8')) as AnswerDoc;
  } catch {
    return empty;
  }
}

export async function writeAnswer(fp: string, askId: string, text: string, by: Answer['by']) {
  if (!safeFp(fp)) throw new Error('bad fp');
  await fs.mkdir(ANS_DIR, { recursive: true });
  const doc = await readAnswers(fp);
  const now = Date.now();
  doc.answers[askId] = { a: text.trim(), t: now, by };
  doc.updated = now;
  const f = path.join(ANS_DIR, fp + '.json');
  await fs.writeFile(f + '.tmp', JSON.stringify(doc));
  await fs.rename(f + '.tmp', f);
  updatedCache.set(fp, now);
}

/** fp → when its answers last changed, for the lectures in the library. */
export function answersIndex(fps: string[]): Record<string, number> {
  if (!updatedCache.size && existsSync(ANS_DIR)) {
    for (const f of readdirSync(ANS_DIR)) {
      if (!f.endsWith('.json')) continue;
      try {
        updatedCache.set(f.slice(0, -5), statSync(path.join(ANS_DIR, f)).mtimeMs);
      } catch {
        /* gone */
      }
    }
  }
  return Object.fromEntries(fps.filter((fp) => updatedCache.has(fp)).map((fp) => [fp, updatedCache.get(fp)!]));
}

// ---------- what still needs an answer ----------
export async function pending(store: Store): Promise<Pending[]> {
  const out: Pending[] = [];
  for (const item of store.live()) {
    const L = store.lecture(item.id);
    if (!L?.ink || !existsSync(L.ink)) continue;
    let doc: InkDoc;
    try {
      doc = JSON.parse(await fs.readFile(L.ink, 'utf8')) as InkDoc;
    } catch {
      continue;
    }
    const pages = pagesOf(doc, item.pages);
    if (!pages.some((p) => p.q.length)) continue;
    const ans = (await readAnswers(item.fp)).answers;
    let qn = 0;
    pages.forEach((p, page) => {
      for (const q of p.q.slice().sort((a, b) => a.t - b.t)) {
        qn++;
        if (q.resolved) continue;
        const asks = [{ id: q.id, text: q.note ?? '', kind: 'first' as const }, ...(q.asks ?? [])];
        const history: Pending['history'] = [];
        for (const a of asks) {
          const got = ans[a.id];
          if (got) {
            history.push({ q: a.kind === 'redo' ? '(다시 답해 달라고 함)' : a.text || '(메모 없이 상자만 표시)', a: got.a });
            continue;
          }
          out.push({
            askId: a.id, itemId: item.id, fp: item.fp, qid: q.id, qn, page, pdfPage: p.pdf,
            box: [q.x, q.y, q.w, q.h], kind: a.kind, text: a.text, history: history.slice(),
          });
          break; // later asks wait for this answer
        }
      }
    });
  }
  return out;
}

// ---------- material for one ask ----------
export function run(cmd: string, args: string[], opts: { cwd?: string; input?: string; env?: NodeJS.ProcessEnv; timeout?: number }) {
  return new Promise<{ code: number | null; out: string; err: string }>((resolve) => {
    const ch = spawn(cmd, args, { cwd: opts.cwd, env: opts.env ?? process.env, windowsHide: true });
    let out = '';
    let err = '';
    ch.stdout.on('data', (d) => (out += d));
    ch.stderr.on('data', (d) => (err += d));
    const timer = opts.timeout ? setTimeout(() => ch.kill(), opts.timeout) : null;
    ch.on('error', (e) => {
      err += String(e);
    });
    ch.on('close', (code) => {
      if (timer) clearTimeout(timer);
      resolve({ code, out, err });
    });
    ch.stdin.end(opts.input ?? '');
  });
}

const KIND_LABEL = { first: '처음 질문', follow: '이어서 묻는 질문', redo: '다시 답해 달라는 요청' };

/** Pictures, text and a context note for one ask, in WORK_DIR/<askId>/. */
export async function prepare(store: Store, p: Pending): Promise<{ dir: string; context: string; addDirs: string[] }> {
  const L = store.lecture(p.itemId);
  if (!L || !L.ink) throw new Error('강의를 찾지 못했어요');
  // The picture comes from the 「(필기)」 PDF: make sure it has the latest handwriting.
  const inkT = statSync(L.ink).mtimeMs;
  if (!L.flat || !existsSync(L.flat) || statSync(L.flat).mtimeMs < inkT) {
    await store.run(() => store.makeFlat(p.itemId));
  }
  const flat = store.lecture(p.itemId)?.flat;
  if (!flat || !existsSync(flat)) throw new Error('필기 PDF를 만들지 못했어요');

  const dir = path.join(WORK_DIR, p.askId);
  await fs.mkdir(dir, { recursive: true });
  const argsFile = path.join(dir, 'args.json');
  await fs.writeFile(
    argsFile,
    JSON.stringify({ flat, page: p.page, box: p.box, orig: L.pdf, origPage: p.pdfPage ?? -1, out: dir }),
  );
  const r = await run('python', [path.join(HERE, 'qa_render.py'), argsFile], {
    env: { ...process.env, PYTHONIOENCODING: 'utf-8' },
    timeout: 60_000,
  });
  if (r.code !== 0) throw new Error('쪽 그림을 못 만들었어요: ' + r.err.slice(-300));
  const text = (JSON.parse(r.out || '{}') as { text?: Record<string, string> }).text ?? {};

  const weekFiles = existsSync(L.weekDir)
    ? readdirSync(L.weekDir, { withFileTypes: true })
        .filter((f) => !f.name.startsWith('.') && !f.name.endsWith(' (필기).pdf'))
        .map((f) => f.name + (f.isDirectory() ? '\\' : ''))
    : [];
  const app = L.courseDir ? path.join(L.courseDir, 'study-app') : null;
  const hasApp = !!app && existsSync(path.join(app, 'course.yaml'));

  const where = [L.semester, L.course, L.week].filter(Boolean).join(' › ');
  const lines = [
    `# Q${p.qn} — ${where ? where + ' › ' : ''}${L.item.name} · ${p.page + 1}쪽`,
    '',
    `이번에 답할 것: **${KIND_LABEL[p.kind]}**`,
    p.kind === 'redo'
      ? '앞의 답이 마음에 들지 않았대요. 다른 방식(다른 설명 순서, 예시, 그림처럼 풀어 쓰기)으로 새로 답해 주세요.'
      : p.text
        ? `학생이 쓴 말: «${p.text}»`
        : '학생이 메모 없이 상자만 표시했어요. 표시한 부분에서 헷갈릴 만한 점을 짚어 설명해 주세요.',
    '',
  ];
  if (p.history.length) {
    lines.push('## 같은 질문에서 앞서 나눈 대화', '');
    for (const h of p.history) lines.push(`학생: ${h.q}`, '', `답: ${h.a}`, '');
  }
  lines.push(
    '## 파일',
    `- \`${path.join(dir, 'crop.png')}\` — 질문 영역 확대 (주황 점선 상자)`,
    `- \`${path.join(dir, 'page.png')}\` — 그 쪽 전체, 학생 손글씨 포함`,
    `- 강의 PDF: \`${L.pdf}\`` + (p.pdfPage === null ? ' (질문은 학생이 끼워 넣은 빈 쪽에 있어요)' : ` — 원본 ${p.pdfPage + 1}쪽`),
    `- 같은 주차 폴더: \`${L.weekDir}\`` + (weekFiles.length ? ` — ${weekFiles.join(', ')}` : ''),
  );
  if (hasApp) lines.push(`- 이 과목 study-os 학습앱: \`${app}\` (units/*.json 단원, _work/ 강의 텍스트·녹음)`);
  lines.push('');
  const pages = Object.entries(text);
  if (pages.length) {
    lines.push('## 강의 PDF 글자 (질문 쪽 앞뒤, 원본 쪽 번호)', '');
    for (const [n, t] of pages) lines.push(`--- ${n}쪽${p.pdfPage !== null && Number(n) === p.pdfPage + 1 ? ' (질문 쪽)' : ''} ---`, t, '');
  }
  const context = lines.join('\n');
  await fs.writeFile(path.join(dir, 'context.md'), context);
  return { dir, context, addDirs: [L.courseDir ?? L.weekDir] };
}

const PROMPT = `너는 대학생의 필기 앱 Dumbo Notes의 질문 도우미야. 학생이 아이패드로 강의 PDF에 필기하다가
이해가 안 되는 곳을 주황 점선 상자로 표시했고, 네 답은 그 자리에 카드로 붙어.

먼저 Read로 crop.png(질문 영역)와 page.png(그 쪽 전체)를 열어 봐. 학생 손글씨도 읽어.
아래 맥락을 보고, 부족하면 같은 주차 폴더의 자료(녹음 텍스트, 슬라이드)나 study-os 단원을 Read·Grep으로 찾아봐도 돼.

답 규칙
- 한국어로, 핵심부터. 보통 3~10줄, 꼭 필요할 때만 더 길게. 짧은 소제목·목록은 써도 돼.
- 수식은 LaTeX: 줄 안은 $...$, 따로 쓰는 식은 $$...$$.
- 강의 슬라이드의 기호·용어를 따르고, 자료에서 확인 못 한 내용은 끝에 (추론)이라고 붙여.
- 답만 써. "답변:" 같은 머리말, 인사, 파일·이미지를 열어 봤다는 말은 쓰지 마.

`;

// ---------- Claude Code, headless ----------
let claudePath: string | null | undefined;

export async function findClaude(): Promise<string | null> {
  if (claudePath !== undefined) return claudePath;
  const env = process.env.DUMBO_CLAUDE;
  if (env && existsSync(env)) return (claudePath = env);
  const onPath = await new Promise<string | null>((res) =>
    execFile('where.exe', ['claude'], { windowsHide: true }, (e, out) =>
      res(e ? null : (out.split(/\r?\n/).map((l) => l.trim()).find((l) => /\.exe$/i.test(l)) ?? null)),
    ),
  );
  if (onPath) return (claudePath = onPath);
  const local = path.join(os.homedir(), '.local', 'bin', 'claude.exe');
  if (existsSync(local)) return (claudePath = local);
  // The copy that comes with the Claude desktop app: <AppData>\Claude\claude-code\<version>\<hash>\claude.exe
  const base = path.join(process.env.APPDATA ?? path.join(os.homedir(), 'AppData', 'Roaming'), 'Claude', 'claude-code');
  const found: { v: number[]; p: string }[] = [];
  if (existsSync(base)) {
    for (const v of readdirSync(base)) {
      const vd = path.join(base, v);
      try {
        for (const h of readdirSync(vd)) {
          const p = path.join(vd, h, 'claude.exe');
          if (existsSync(p)) found.push({ v: v.split('.').map(Number), p });
        }
      } catch {
        /* not a folder */
      }
    }
  }
  found.sort((a, b) => {
    for (let i = 0; i < 4; i++) if ((a.v[i] ?? 0) !== (b.v[i] ?? 0)) return (b.v[i] ?? 0) - (a.v[i] ?? 0);
    return 0;
  });
  return (claudePath = found[0]?.p ?? null);
}

/** Environment for the headless run, without what a Claude app session leaves behind. */
export function cleanEnv(): NodeJS.ProcessEnv {
  const e: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (/^(CLAUDECODE|CLAUDE_CODE_(?!OAUTH_TOKEN)|CLAUDE_AGENT|CLAUDE_DESKTOP|ANTHROPIC_BASE_URL|MCP_)/i.test(k)) continue;
    e[k] = v;
  }
  return e;
}

export interface QaStatus {
  waiting: number; // asks without an answer
  running: string | null; // the ask being answered now
  auto: boolean; // answers come by themselves
  problem: string; // why they don't, in words for the student
}

export class QA {
  status: QaStatus = { waiting: 0, running: null, auto: false, problem: '' };
  private store: Store;
  private timer: NodeJS.Timeout | null = null;
  private busy = false;
  private failed = new Map<string, number>();
  private pauseUntil = 0;

  constructor(store: Store) {
    this.store = store;
  }

  /** Look for new asks soon (after a sync, or new handwriting). */
  kick(delay = 4000) {
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      this.loop().catch((e) => log('질문 답 오류', e));
    }, delay);
  }

  async refresh() {
    this.status.waiting = (await pending(this.store)).length;
    return this.status;
  }

  private async loop() {
    if (this.busy) return;
    this.busy = true;
    try {
      for (;;) {
        const list = await pending(this.store);
        this.status.waiting = list.length;
        const claude = await findClaude();
        this.status.auto = !!claude && Date.now() >= this.pauseUntil;
        if (!claude) this.status.problem = '노트북에 Claude Code가 없어요';
        if (!this.status.auto || !list.length) break;
        const p = list.find((x) => Date.now() - (this.failed.get(x.askId) ?? 0) > RETRY_AFTER);
        if (!p) {
          this.kick(RETRY_AFTER);
          break;
        }
        this.status.running = p.askId;
        try {
          const answer = await this.answer(claude!, p);
          await writeAnswer(p.fp, p.askId, answer, 'auto');
          this.status.problem = '';
          log('질문에 답함', `Q${p.qn}`, p.askId);
        } catch (e) {
          const msg = (e as Error).message;
          this.failed.set(p.askId, Date.now());
          if (/auth|log ?in|sign ?in|credential|token|401/i.test(msg)) {
            this.pauseUntil = Date.now() + LOGIN_PAUSE;
            this.status.auto = false;
            this.status.problem = '노트북에서 Claude Code 로그인이 필요해요';
            this.kick(LOGIN_PAUSE);
          } else if (/usage limit|rate limit|429|overloaded/i.test(msg)) {
            this.pauseUntil = Date.now() + LOGIN_PAUSE;
            this.status.problem = 'Claude 사용량이 다 됐어요. 잠시 뒤에 다시 해요';
            this.kick(LOGIN_PAUSE);
          } else {
            this.status.problem = '답을 만들지 못한 질문이 있어요 (15분 뒤 다시)';
          }
          log('질문 답 실패', p.askId, msg);
        } finally {
          this.status.running = null;
        }
      }
    } finally {
      this.busy = false;
    }
  }

  private async answer(claude: string, p: Pending): Promise<string> {
    const { dir, context, addDirs } = await prepare(this.store, p);
    const args = ['-p', '--output-format', 'json', '--max-turns', '16', '--allowedTools', 'Read,Glob,Grep'];
    for (const d of addDirs) args.push('--add-dir', d);
    const r = await run(claude, args, { cwd: dir, input: PROMPT + context, env: cleanEnv(), timeout: TIME_LIMIT });
    let res: { is_error?: boolean; result?: string; subtype?: string } = {};
    try {
      res = JSON.parse(r.out.trim().split(/\r?\n/).pop() ?? '{}');
    } catch {
      throw new Error(`Claude 실행 실패 (code ${r.code}): ${(r.err || r.out).slice(-400)}`);
    }
    if (res.is_error || !res.result?.trim()) throw new Error(res.result || res.subtype || r.err.slice(-400) || '빈 답');
    return res.result.trim();
  }
}
