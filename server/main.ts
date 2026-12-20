// Dumbo Notes laptop server.
//   http://<laptop>:8764   setup page (certificate for the iPad), laptop viewer (/dumbo-notes/)
//   https://<laptop>:8765  sync API, used by the iPad/iPhone app over home Wi-Fi
// Run:  node main.ts                 (normally started hidden at Windows sign-in)
//       node main.ts --root <folder>  change where lecture folders live (moves existing files)
import { timingSafeEqual } from 'node:crypto';
import { createReadStream, existsSync, statSync } from 'node:fs';
import fs from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ensureCerts, type ServerCert } from './certs.ts';
import { HOME, lanAddresses, loadConfig, log, saveConfig } from './config.ts';
import type { InkDoc } from './flatten.ts';
import { answersIndex, pending, prepare, QA, readAnswers, writeAnswer } from './qa.ts';
import { Store, type Lib } from './store.ts';
import { Maker } from './make.ts';
import { Study, type LogEvent } from './study.ts';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const APP_DIST = path.join(HERE, '..', 'app', 'dist');
const MAX_BODY = 400 * 1024 * 1024;

const config = loadConfig();
const store = new Store(config.root);

// ---------- command line ----------
const argRoot = process.argv.indexOf('--root');
if (argRoot > 0) {
  const to = path.resolve(process.argv[argRoot + 1] ?? '');
  await store.load();
  await store.moveRoot(to);
  config.root = to;
  saveConfig(config);
  console.log('데이터 폴더를 바꿨어요:', to);
  process.exit(0);
}

await store.load();
const qa = new QA(store);
const study = new Study(config.studyOs);
const maker = new Maker(store, config.studyOs);
maker.onDone = () => study.refresh(); // the app was rebuilt: the next sync sends the new files

// ---------- PDF facts (same fingerprint as pdf.js in the app) ----------
const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');

// Same sorting as study-os ingest.py (classify_pdf): only slide decks go to the iPad by themselves.
const NOTE_WORDS = /필기|노트|note|메모|정리|굿노트|goodnotes|notability|손글씨|handwrit/i;
const SYLLABUS_WORDS = /syllabus|강의\s*계획|강의계획서|course\s*info|공지/i;
const EXAM_WORDS = /기출|시험|midterm|final|quiz|퀴즈|exam|중간|기말/i;
const HW_WORDS = /과제|숙제|hw\d*|homework|assignment|problem\s*set|pset/i;

async function pdfInfo(file: string) {
  const task = pdfjs.getDocument({ data: new Uint8Array(await fs.readFile(file)), verbosity: 0 });
  try {
    const doc = await task.promise;
    const name = path.basename(file);
    const n = Math.min(doc.numPages, 12);
    let land = 0;
    let chars = 0;
    for (let i = 1; i <= n; i++) {
      const pg = await doc.getPage(i);
      const vp = pg.getViewport({ scale: 1 });
      if (vp.width > vp.height * 1.1) land++;
      const tc = await pg.getTextContent();
      chars += tc.items.map((it) => ('str' in it ? it.str : '')).join('').replace(/\s/g, '').length;
    }
    chars /= Math.max(1, n);
    const kind = NOTE_WORDS.test(name)
      ? 'notes'
      : SYLLABUS_WORDS.test(name)
        ? 'syllabus'
        : EXAM_WORDS.test(name) && land * 2 < n
          ? 'exam'
          : HW_WORDS.test(name)
            ? 'hw'
            : land * 2 >= n
              ? 'slides'
              : chars < 40
                ? 'notes'
                : 'doc';
    return { fp: doc.fingerprints[0] ?? file, pages: doc.numPages, kind };
  } finally {
    await task.destroy();
  }
}

// ---------- helpers ----------
type Access = 'rw' | 'ro' | null;
const failures = new Map<string, { n: number; at: number }>();

function isLocal(req: http.IncomingMessage) {
  const a = req.socket.remoteAddress ?? '';
  return a === '127.0.0.1' || a === '::1' || a === '::ffff:127.0.0.1';
}

/** Opened on this laptop as localhost itself (not a web page that points some other name at us). */
function isLocalPage(req: http.IncomingMessage) {
  return isLocal(req) && /^(localhost|127\.0\.0\.1)(:\d+)?$/.test(req.headers.host ?? '');
}

function access(req: http.IncomingMessage, secure: boolean): Access {
  const auth = req.headers.authorization ?? '';
  const given = Buffer.from(auth.replace(/^Bearer\s+/i, '').trim().toUpperCase());
  const want = Buffer.from(config.code);
  if (given.length === want.length && timingSafeEqual(given, want)) return 'rw';
  // The laptop's own viewer: same machine, plain http, our own page.
  const origin = req.headers.origin;
  if (!secure && isLocalPage(req) && (!origin || origin === `http://${req.headers.host}`)) return 'ro';
  return null;
}

function cors(req: http.IncomingMessage, res: http.ServerResponse) {
  const origin = req.headers.origin;
  if (origin) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, OPTIONS');
    res.setHeader('Access-Control-Allow-Private-Network', 'true');
    res.setHeader('Access-Control-Max-Age', '600');
  }
}

function send(res: http.ServerResponse, status: number, body: unknown, type = 'application/json; charset=utf-8') {
  const data = typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body);
  res.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-store' });
  res.end(data);
}

async function body(req: http.IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let n = 0;
  for await (const c of req) {
    n += (c as Buffer).length;
    if (n > MAX_BODY) throw new Error('too large');
    chunks.push(c as Buffer);
  }
  return Buffer.concat(chunks);
}

function sendFile(res: http.ServerResponse, file: string, type: string) {
  const st = statSync(file);
  res.writeHead(200, { 'Content-Type': type, 'Content-Length': st.size, 'Cache-Control': 'no-store' });
  createReadStream(file).pipe(res);
}

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.webmanifest': 'application/manifest+json',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.pdf': 'application/pdf',
  '.wasm': 'application/wasm',
  '.bcmap': 'application/octet-stream',
  '.pfb': 'application/octet-stream',
  '.ttf': 'font/ttf',
  '.icc': 'application/octet-stream',
};

// ---------- pages ----------
const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);

function page(title: string, inner: string) {
  return `<!doctype html><html lang="ko"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)}</title><style>
body{font:15px/1.6 -apple-system,'Apple SD Gothic Neo','Malgun Gothic',sans-serif;color:#1c1c1e;background:#f6f6f8;margin:0}
main{max-width:640px;margin:0 auto;padding:28px 20px 60px}h1{font-size:22px;margin:0 0 4px}h2{font-size:17px;margin:28px 0 8px}
.card{background:#fff;border-radius:14px;padding:16px 18px;margin:12px 0;box-shadow:0 1px 3px rgba(0,0,0,.06)}
.muted{color:#6b6b72;font-size:13px}.code{font:700 26px/1.2 ui-monospace,Consolas,monospace;letter-spacing:2px}
.pick{display:flex;align-items:center;gap:10px;padding:8px 0;border-top:1px solid #eee}.pick:first-of-type{border-top:0}
.pick .nm{flex:1;min-width:0;word-break:break-all}.pick button{background:#2f5fd0;color:#fff;border:0;border-radius:8px;padding:7px 12px;font:600 13px inherit;cursor:pointer}
.addr{font:600 16px ui-monospace,Consolas,monospace;word-break:break-all}a.btn{display:inline-block;background:#2f5fd0;color:#fff;padding:10px 16px;border-radius:10px;text-decoration:none;font-weight:600;margin:6px 0}
ol{padding-left:22px}li{margin:6px 0}code{background:#f0f0f3;padding:1px 5px;border-radius:5px}.ok{color:#1f8a4c;font-weight:700}
</style></head><body><main>${inner}</main></body></html>`;
}

function syncAddresses(host?: string) {
  const ips = lanAddresses();
  const list = ips.map((ip) => `https://${ip}:${config.httpsPort}`);
  list.push(`https://${os.hostname().toLowerCase()}.local:${config.httpsPort}`); // still found when the IP changes
  if (host && !ips.includes(host) && host !== 'localhost' && host !== '127.0.0.1') list.unshift(`https://${host}:${config.httpsPort}`);
  return list;
}

const KIND: Record<string, string> = { hw: '과제', exam: '시험·기출', notes: '필기·스캔', syllabus: '강의계획서', doc: '문서' };

/** PDFs in week folders that are not slide decks: sent to the iPad only when picked here. */
function othersSection() {
  const list = store.others;
  if (!list.length) return '';
  const rows = list
    .map(
      (o) => `<div class="pick"><div class="nm"><b>${esc(path.posix.basename(o.rel))}</b><br>
<span class="muted">${esc(o.sem)} › ${esc(o.course)} › ${esc(o.week)} · ${esc(KIND[o.kind] ?? o.kind)}</span></div>
<form method="post" action="/pick"><input type="hidden" name="rel" value="${esc(o.rel)}"><button>아이패드로 보내기</button></form></div>`,
    )
    .join('');
  return `<h2>아이패드로 안 보낸 PDF</h2><div class="card"><div class="muted">강의 슬라이드는 저절로 가요. 과제·기출 같은 PDF는 필기하고 싶은 것만 보내세요. 다음 동기화 때 서재에 들어가요.</div>${rows}</div>`;
}

function qaSection() {
  const s = qa.status;
  const state = s.running
    ? '지금 답을 만드는 중이에요'
    : s.auto
      ? '동기화하면 노트북이 알아서 답해요'
      : s.problem || '자동 답 꺼짐';
  const login = /로그인|Claude Code가 없/.test(s.problem)
    ? `<br><span class="muted">자동으로 답하려면 이 노트북에서 Claude Code 로그인이 한 번 필요해요 (server/README.md「질문 답」).</span>`
    : '';
  return `<h2>질문 답</h2><div class="card">답을 기다리는 질문 ${s.waiting}개 · ${esc(state)}${login}</div>`;
}

function studySection() {
  let apps: ReturnType<Study['list']> = [];
  try {
    apps = study.list();
  } catch {
    /* study-os folder unreadable */
  }
  if (!apps.length)
    return `<h2>학습앱</h2><div class="card muted">study-os 학습앱을 찾지 못했어요 (<code>${esc(config.studyOs)}\dist</code>). 경로가 다르면 config.json의 <code>studyOs</code>를 고쳐 주세요.</div>`;
  const rows = apps
    .map((a) => `<li>${esc(a.title)} <span class="muted">· ${(a.size / 1e6).toFixed(0)}MB · ${esc(a.built || '')}</span></li>`)
    .join('');
  return `<h2>학습앱</h2><div class="card">아이패드가 동기화할 때 받아 두고, 서재의 과목 「학습앱」이나 필기 화면의 책 버튼으로 열어요. 「Claude에게 질문」과 채점은 집 와이파이에서만 돼요.<ul>${rows}</ul></div>`;
}

function makeSection() {
  const jobs = maker.jobs.slice(-6).reverse();
  if (!jobs.length) return '';
  const state = (j: (typeof jobs)[number]) =>
    j.status === 'queued' ? '대기 중' : j.status === 'running' ? `만드는 중 · ${esc(j.doing ?? '')} · 도구 ${j.steps ?? 0}번` : j.status === 'done' ? '만듦' : `실패 · ${esc(j.error ?? '')}`;
  const rows = jobs
    .map((j) => `<li>${esc(j.course)} ${esc(j.week)} <span class="muted">· ${state(j)} · ${esc(new Date(j.created).toLocaleString('ko-KR'))}</span></li>`)
    .join('');
  return `<h2>학습자료 만들기</h2><div class="card">아이패드 서재의 주차 줄이나 필기 화면 책 버튼에서 맡긴 작업이에요. 기록: <code>${esc(path.join(HOME, 'make'))}</code><ul>${rows}</ul></div>`;
}

function setupPage(req: http.IncomingMessage) {
  const host = (req.headers.host ?? '').replace(/:\d+$/, '');
  const addrs = syncAddresses(host);
  const s = store.summary();
  const last = store.st.lastSync;
  if (isLocalPage(req)) {
    return page(
      'Dumbo Notes 노트북 서버',
      `<h1>Dumbo Notes 노트북 서버</h1><div class="muted">켜져 있어요 · ${esc(os.hostname())}</div>
<div class="card">강의 ${s.lib.items.length}개 · 학기 ${s.lib.semesters.length}개<br>
<span class="muted">데이터 폴더</span> <code>${esc(store.root)}</code><br>
<span class="muted">마지막 동기화</span> ${last ? esc(new Date(last.at).toLocaleString('ko-KR')) + ' · ' + esc(last.device) : '아직 없음'}</div>
<a class="btn" href="/dumbo-notes/">노트북에서 필기 보기</a>
${qaSection()}
${studySection()}
${makeSection()}
${othersSection()}
<h2>아이패드 · 아이폰 연결 (처음 한 번)</h2>
<div class="card"><ol>
<li>아이패드 <b>Safari</b>에서 아래 주소를 열고, 안내대로 인증서를 설치하고 신뢰로 켜요.<br><span class="addr">${lanAddresses().map((ip) => `http://${ip}:${config.httpPort}`).join('<br>')}</span></li>
<li>Dumbo Notes 앱 → 서재 → <b>동기화</b> → 아래 주소와 연결 코드를 넣어요.<br>
<span class="muted">노트북 주소</span><br><span class="addr">${addrs.map(esc).join('<br>') || '(와이파이에 연결되어 있지 않아요)'}</span><br>
<span class="muted">연결 코드</span><br><span class="code">${esc(config.code)}</span></li>
</ol><div class="muted">아이패드와 노트북이 같은 와이파이에 있어야 해요. 연결 코드는 이 노트북 화면에서만 보여요.</div></div>`,
    );
  }
  return page(
    'Dumbo Notes 연결',
    `<h1>Dumbo Notes 연결</h1><div class="muted">노트북: ${esc(os.hostname())}</div>
<h2>1. 인증서 설치</h2><div class="card">
<a class="btn" href="/ca.crt">인증서 받기</a>
<ol><li>「허용」을 누르면 프로파일이 다운로드돼요.</li>
<li><b>설정</b> 앱 → <b>일반 → VPN 및 기기 관리</b> → ‘Dumbo Notes (${esc(os.hostname())})’ → <b>설치</b></li>
<li><b>설정 → 일반 → 정보 → 인증서 신뢰 설정</b> → ‘Dumbo Notes (${esc(os.hostname())})’ 를 <b>켜기</b></li></ol></div>
<h2>2. 확인</h2><div class="card">아래를 눌러 “연결 OK”가 나오면 성공이에요.<br>
${addrs.map((a) => `<a class="btn" href="${esc(a)}/">${esc(a)}</a>`).join('<br>')}</div>
<h2>3. 앱에서 연결</h2><div class="card">Dumbo Notes 앱 → 서재 → <b>동기화</b> → 노트북 주소 <span class="addr">${esc(addrs[0] ?? '')}</span> 와
노트북 화면(<code>http://localhost:${config.httpPort}</code>)에 보이는 연결 코드를 넣어요.</div>`,
  );
}

// ---------- API ----------
async function api(req: http.IncomingMessage, res: http.ServerResponse, url: URL, acc: Exclude<Access, null>) {
  const sm = url.pathname.match(/^\/api\/study\/([^/]+)\/(manifest|log|ask|f)(?:\/(.+))?$/);
  if (sm) return studyApi(req, res, decodeURIComponent(sm[1]), sm[2], sm[3] ? decodeURIComponent(sm[3]) : '');
  if (url.pathname === '/api/study' && req.method === 'GET') return send(res, 200, { apps: study.list() });
  if (url.pathname === '/api/make') {
    if (req.method === 'GET') return send(res, 200, { jobs: await maker.list() });
    if (req.method === 'POST') {
      const b = JSON.parse((await body(req)).toString('utf8') || '{}') as { courseId?: string; week?: string };
      try {
        return send(res, 200, { job: await maker.request(String(b.courseId ?? ''), String(b.week ?? '')), jobs: await maker.list() });
      } catch (e) {
        return send(res, 400, { error: (e as Error).message });
      }
    }
  }
  const m = url.pathname.match(/^\/api\/(\w+)(?:\/([^/]+))?$/);
  if (!m) return send(res, 404, { error: 'not found' });
  const [, what, rawId] = m;
  const id = rawId ? decodeURIComponent(rawId) : '';
  const method = req.method ?? 'GET';

  if (what === 'hello' && method === 'GET') {
    return send(res, 200, { ok: true, name: os.hostname(), addresses: syncAddresses(), readonly: acc === 'ro' });
  }

  if (what === 'sync' && method === 'POST') {
    const b = JSON.parse((await body(req)).toString('utf8') || '{}') as { device?: string; lib?: Partial<Lib> };
    const out = await store.run(async () => {
      await store.scan(pdfInfo);
      try {
        store.linkStudy(study.list());
      } catch (e) {
        log('학습앱 연결 실패', e);
      }
      if (acc === 'rw' && b.lib) store.merge(b.lib);
      await store.arrange();
      if (acc === 'rw') store.st.lastSync = { at: Date.now(), device: String(b.device ?? '기기').slice(0, 60) };
      await store.finish();
      return { ...store.summary(), imgs: await store.imageKeys(), now: Date.now() };
    });
    qa.kick();
    const answers = answersIndex(out.lib.items.map((i) => i.fp));
    return send(res, 200, { ...out, answers, qa: await qa.refresh(), make: await maker.list() });
  }

  if (what === 'qa' && method === 'GET') {
    return send(res, 200, { answers: answersIndex(store.live().map((i) => i.fp)), qa: await qa.refresh() });
  }

  if (what === 'answers' && method === 'GET') {
    return send(res, 200, await readAnswers(id));
  }

  if (what === 'pdf') {
    const item = store.item(id);
    if (!item) return send(res, 404, { error: 'no such lecture' });
    if (method === 'GET') {
      const p = store.pdfPath(id);
      return p ? sendFile(res, p, 'application/pdf') : send(res, 404, { error: 'no pdf' });
    }
    if (method === 'PUT' && acc === 'rw') {
      const data = await body(req);
      await store.run(async () => {
        await store.putPdf(item, new Uint8Array(data));
        await store.finish();
      });
      return send(res, 200, { ok: true });
    }
  }

  if (what === 'ink') {
    const item = store.itemByFp(id);
    if (!item) return send(res, 404, { error: 'no such lecture' });
    if (method === 'GET') {
      const p = store.inkPath(item);
      return p ? sendFile(res, p, 'application/json') : send(res, 404, { error: 'no ink' });
    }
    if (method === 'PUT' && acc === 'rw') {
      const doc = JSON.parse((await body(req)).toString('utf8')) as InkDoc;
      if (!doc || typeof doc.pages !== 'object') return send(res, 400, { error: 'bad ink' });
      await store.run(async () => {
        await store.putInk(item, doc);
        await store.finish();
      });
      qa.kick();
      return send(res, 200, { ok: true });
    }
  }

  if (what === 'img') {
    const p = store.imgPath(id);
    if (!p) return send(res, 400, { error: 'bad key' });
    if (method === 'GET') return existsSync(p) ? sendFile(res, p, 'application/octet-stream') : send(res, 404, { error: 'no image' });
    if (method === 'PUT' && acc === 'rw') {
      const data = await body(req);
      await fs.writeFile(p + '.tmp', data);
      await fs.rename(p + '.tmp', p);
      return send(res, 200, { ok: true });
    }
  }

  return send(res, acc === 'ro' && method === 'PUT' ? 403 : 405, { error: 'not allowed' });
}

// ---------- study-os apps ----------
async function studyApi(req: http.IncomingMessage, res: http.ServerResponse, id: string, what: string, rest: string) {
  const method = req.method ?? 'GET';
  if (what === 'manifest' && method === 'GET') return send(res, 200, { files: study.manifest(id) });
  if (what === 'f' && method === 'GET') {
    const f = await study.file(id, rest);
    return f ? send(res, 200, f.data, f.type) : send(res, 404, { error: 'no such file' });
  }
  if (what === 'log') {
    if (method === 'GET') return send(res, 200, { log: await study.readLog(id) });
    if (method === 'PUT') {
      const b = JSON.parse((await body(req)).toString('utf8') || '{}') as { log?: LogEvent[] };
      return send(res, 200, { log: await study.mergeLog(id, Array.isArray(b.log) ? b.log : []) });
    }
  }
  if (what === 'ask' && method === 'POST') {
    const b = JSON.parse((await body(req)).toString('utf8') || '{}') as { prompt?: string };
    if (!b.prompt?.trim()) return send(res, 400, { error: 'empty prompt' });
    try {
      return send(res, 200, { text: await study.ask(String(b.prompt).slice(0, 200_000)) });
    } catch (e) {
      return send(res, 502, { error: (e as Error).message });
    }
  }
  return send(res, 405, { error: 'not allowed' });
}

function handler(secure: boolean, certs: () => ServerCert) {
  return async (req: http.IncomingMessage, res: http.ServerResponse) => {
    try {
      const url = new URL(req.url ?? '/', 'http://x');
      const p = url.pathname;
      // Other web pages may call the API (with the code), never read the other pages.
      if (p.startsWith('/api/')) cors(req, res);
      if (req.method === 'OPTIONS') return send(res, 204, '');

      if (p.startsWith('/api/')) {
        const ip = req.socket.remoteAddress ?? '';
        const f = failures.get(ip);
        if (f && f.n >= 10 && Date.now() - f.at < 60_000) return send(res, 429, { error: 'too many tries' });
        const acc = access(req, secure);
        if (!acc) {
          failures.set(ip, { n: (f && Date.now() - f.at < 60_000 ? f.n : 0) + 1, at: Date.now() });
          return send(res, 401, { error: 'wrong code' });
        }
        return await api(req, res, url, acc);
      }
      if (p === '/ca.crt') {
        res.writeHead(200, {
          'Content-Type': 'application/x-x509-ca-cert',
          'Content-Disposition': `attachment; filename="dumbo-notes-${os.hostname()}.crt"`,
        });
        return res.end(certs().caPem);
      }
      if (p === '/' && secure) {
        return send(res, 200, page('연결 OK', `<h1 class="ok">연결 OK</h1><p>인증서가 신뢰되어 있어요. 이제 Dumbo Notes 앱에서 동기화할 수 있어요.</p>`), MIME['.html']);
      }
      if (p.startsWith('/qa/')) {
        // For qa-cli.ts on this laptop (a Claude Code session answering by hand). The custom header
        // keeps web pages out: a browser can't send it without asking first, and we never say yes.
        if (secure || !isLocalPage(req) || req.headers['x-dumbo'] !== '1' || req.headers.origin) return send(res, 403, { error: 'forbidden' });
        if (p === '/qa/list' && req.method === 'GET') {
          const list = await pending(store);
          const out = [];
          for (const it of list) {
            try {
              const { dir, context } = await prepare(store, it);
              out.push({ askId: it.askId, q: `Q${it.qn}`, kind: it.kind, dir, context });
            } catch (e) {
              out.push({ askId: it.askId, q: `Q${it.qn}`, error: (e as Error).message });
            }
          }
          return send(res, 200, { pending: out });
        }
        if (p === '/qa/answer' && req.method === 'POST') {
          const b = JSON.parse((await body(req)).toString('utf8') || '{}') as { askId?: string; text?: string };
          const it = (await pending(store)).find((x) => x.askId === b.askId);
          if (!it || !b.text?.trim()) return send(res, 400, { error: it ? 'empty answer' : 'no such question waiting' });
          await writeAnswer(it.fp, it.askId, b.text, 'laptop');
          log('질문에 답함 (노트북에서)', `Q${it.qn}`, it.askId);
          return send(res, 200, { ok: true });
        }
        return send(res, 404, { error: 'not found' });
      }
      if (p === '/pick' && req.method === 'POST') {
        // Only from the page above, opened on this laptop.
        if (secure || !isLocalPage(req) || req.headers.origin !== `http://${req.headers.host}`) return send(res, 403, 'forbidden', 'text/plain');
        const rel = new URLSearchParams((await body(req)).toString('utf8')).get('rel') ?? '';
        await store.run(async () => {
          if (store.pick(rel)) {
            await store.scan(pdfInfo);
            await store.finish();
            log('아이패드로 보내기', rel);
          }
        });
        res.writeHead(303, { Location: '/' });
        return res.end();
      }
      if (p === '/') {
        if (!secure && isLocalPage(req)) {
          await store.run(async () => {
            await store.scan(pdfInfo); // show PDFs added since the last sync
            await store.finish();
          });
          await qa.refresh();
        }
        return send(res, 200, setupPage(req), MIME['.html']);
      }
      if (p === '/dumbo-notes') {
        res.writeHead(302, { Location: '/dumbo-notes/' });
        return res.end();
      }
      // The laptop viewer opens study apps from here (the iPad has them in its own cache). Course
      // material: only for this laptop's own browser.
      const sp = p.match(/^\/dumbo-notes\/study\/([^/]+)\/(.*)$/);
      if (sp && !secure) {
        if (!isLocalPage(req)) return send(res, 403, 'forbidden', 'text/plain');
        const f = await study.file(decodeURIComponent(sp[1]), decodeURIComponent(sp[2]) || 'index.html');
        return f ? send(res, 200, f.data, f.type) : send(res, 404, 'not found', 'text/plain');
      }
      if (p.startsWith('/dumbo-notes/') && !secure) {
        const rel = decodeURIComponent(p.slice('/dumbo-notes/'.length)) || 'index.html';
        const file = path.join(APP_DIST, rel);
        if (!file.startsWith(APP_DIST) || !existsSync(file) || !statSync(file).isFile()) {
          return send(res, 404, existsSync(APP_DIST) ? 'not found' : '앱이 아직 빌드되지 않았어요 (app 폴더에서 npm run build)', 'text/plain; charset=utf-8');
        }
        return sendFile(res, file, MIME[path.extname(file).toLowerCase()] ?? 'application/octet-stream');
      }
      send(res, 404, 'not found', 'text/plain; charset=utf-8');
    } catch (e) {
      log('요청 처리 실패', req.method, req.url, e);
      if (!res.headersSent) send(res, 500, { error: (e as Error).message });
      else res.end();
    }
  };
}

// ---------- start ----------
let certs = ensureCerts(lanAddresses());
const httpsServer = https.createServer({ key: certs.key, cert: certs.cert }, handler(true, () => certs));
const httpServer = http.createServer(handler(false, () => certs));

// The laptop's address changes now and then (another Wi-Fi, router restart): re-make the certificate.
setInterval(() => {
  const next = ensureCerts(lanAddresses());
  if (next.cert !== certs.cert) {
    certs = next;
    httpsServer.setSecureContext({ key: certs.key, cert: certs.cert });
    log('주소가 바뀌어 인증서를 새로 만들었어요');
  }
}, 60_000);

const listen = (srv: http.Server, port: number, what: string) =>
  new Promise<void>((resolve) => {
    srv.once('error', (e: NodeJS.ErrnoException) => {
      if (e.code === 'EADDRINUSE') {
        log(`${port}번 포트를 이미 쓰고 있어요. 서버가 벌써 켜져 있는 것 같아요.`);
        process.exit(0);
      }
      throw e;
    });
    srv.listen(port, '0.0.0.0', () => {
      log(`${what}: ${port}`);
      resolve();
    });
  });

await listen(httpServer, config.httpPort, '연결 안내·노트북 보기 (http)');
await listen(httpsServer, config.httpsPort, '동기화 (https)');
qa.kick(15_000); // questions left from before a restart
void maker.list(); // the laptop page shows them
setTimeout(() => maker.kick(), 20_000); // a job the last run did not finish
log('데이터 폴더:', store.root);
log(`노트북에서 열기: http://localhost:${config.httpPort}`);
