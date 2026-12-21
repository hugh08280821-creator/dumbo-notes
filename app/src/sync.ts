// Sync with the laptop server over home Wi-Fi (M2).
//  - the library: record by record, the newer change wins (the laptop does the merging)
//  - PDFs: sent to the laptop once; PDFs put in the laptop's 필기 folders come back here
//  - handwriting (one document per PDF): the newer copy wins
//  - answers to marked questions: made on the laptop, only received (answers.ts)
// The laptop's own viewer (mode.ts) only receives.
import { loadAnswers, putAnswers, type AnswerDoc } from './answers';
import { imageBlob } from './images';
import { dropItemData, lib, rebuildThumb, saveLibrary, setSyncStatus, syncHooks, type Library, type Item } from './library';
import { VIEWER } from './mode';
import { kvGet, kvKeys, kvSet } from './store';
import { makeActive, setJobs, type Job } from './make';
import { syncStudyApps, syncStudyLogs } from './study';
import { askForm } from './ui';

interface Conn {
  url: string; // https://<laptop>:8765
  code: string;
  alts?: string[]; // other addresses of the same laptop (learned from the server)
  known?: string[]; // every address that has answered, newest first (home, school, …)
  last?: number; // last successful sync
}
interface SyncReply {
  lib: Required<Pick<Library, 'semesters' | 'courses' | 'items'>> & { deleted: Record<string, number> };
  pdfs: string[];
  inks: Record<string, number>;
  imgs: string[];
  make?: Job[];
}
interface QaReply {
  answers: Record<string, number>; // fp → when its answers changed on the laptop
  qa: { waiting: number; running: string | null; auto: boolean; problem: string };
}

const KEY = 'dn-sync';
let conn: Conn | null = VIEWER ? { url: location.origin, code: '' } : JSON.parse(localStorage.getItem(KEY) || 'null');
const saveConn = () => !VIEWER && localStorage.setItem(KEY, JSON.stringify(conn));

let busy = false;
let lastTry = 0;

export interface SyncEnv {
  beforeSync: () => Promise<unknown>; // save open documents first
  openFps: () => Set<string>; // documents on screen: their handwriting is not replaced under them
  afterSync: (changed: boolean) => void;
  toast: (text: string, ms?: number) => void;
  answersChanged: () => void; // new answers to show on open documents
  studyChanged: (logsGrew: string[], appsChanged: boolean) => void; // reload open study apps
  makeChanged: (finished: Job[]) => void; // 「학습자료 만들기」 jobs moved on
}
let env: SyncEnv;

export function setupSync(e: SyncEnv) {
  env = e;
  syncHooks.sync = () => (conn ? syncNow(false) : connectDialog());
  syncHooks.settings = () => connectDialog();
  showStatus();
  // At home: sync once when the app opens or comes back after a while. Quietly: away from
  // home the laptop just isn't there.
  if (conn) setTimeout(() => syncNow(true), 1500);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && conn && Date.now() - lastTry > 5 * 60_000) syncNow(true);
  });
}

function ago(t: number) {
  const m = Math.round((Date.now() - t) / 60_000);
  if (m < 1) return '방금';
  if (m < 60) return `${m}분 전`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h}시간 전`;
  const d = new Date(t);
  return `${d.getMonth() + 1}/${d.getDate()}`;
}

function showStatus() {
  const link = VIEWER
    ? `노트북 보기 전용${conn?.last ? ' · ' + ago(conn.last) + ' 받음' : ''}`
    : !conn
      ? '노트북 연결하기'
      : `노트북 · ${conn.last ? ago(conn.last) + ' 동기화' : '아직 동기화 안 함'}`;
  setSyncStatus(busy, link);
}
setInterval(() => !busy && showStatus(), 60_000);

// ---------- connecting ----------
function normalizeUrl(input: string): string | null {
  const m = input.trim().match(/^(?:https?:\/\/)?([^/:\s]+)(?::(\d+))?/i);
  if (!m) return null;
  const port = !m[2] || m[2] === '8764' ? '8765' : m[2];
  return `https://${m[1]}:${port}`;
}
function normalizeCode(input: string) {
  const c = input.toUpperCase().replace(/[^A-Z0-9]/g, '');
  return c.length === 8 ? `${c.slice(0, 4)}-${c.slice(4)}` : c;
}

async function connectDialog() {
  if (VIEWER) return syncNow(false);
  const help = document.createElement('div');
  help.className = 'dlg-help';
  help.innerHTML = `
    <p>노트북에서 <b>http://localhost:8764</b> 를 열면 주소와 연결 코드가 보여요.</p>
    <p>처음 한 번은 이 아이패드의 <b>Safari</b>로 노트북 안내 페이지(<b>http://노트북주소:8764</b>)를 열어 인증서를 설치하고 신뢰로 켜 주세요.</p>`;
  const r = await askForm(
    '노트북 연결',
    [
      { label: '노트북 주소', value: conn?.url ?? '', placeholder: '예: 192.168.0.12' },
      { label: '연결 코드', value: conn?.code ?? '', placeholder: 'XXXX-XXXX' },
    ],
    '연결하고 동기화',
    help,
  );
  if (!r) return;
  const url = normalizeUrl(r[0]);
  const code = normalizeCode(r[1]);
  if (!url || !code) return env.toast('주소와 연결 코드를 모두 넣어 주세요');
  // Same laptop (same code): keep the addresses it had, so home still works after adding school.
  const same = conn?.code === code;
  const known = same ? [...new Set([conn!.url, ...(conn!.known ?? [])])].filter((u) => u !== url) : [];
  conn = { url, code, known, alts: same ? conn!.alts : undefined, last: conn?.url === url ? conn.last : undefined };
  saveConn();
  showStatus();
  await syncNow(false);
}

class SyncError extends Error {}

async function call(base: string, path: string, init: RequestInit = {}, timeout = 60_000): Promise<Response> {
  const headers = new Headers(init.headers);
  if (conn?.code) headers.set('Authorization', 'Bearer ' + conn.code);
  const res = await fetch(base + path, { ...init, headers, cache: 'no-store', signal: AbortSignal.timeout(timeout) });
  if (res.status === 401) throw new SyncError('연결 코드가 맞지 않아요. 노트북 화면(http://localhost:8764)의 코드를 확인하세요.');
  if (!res.ok) throw new SyncError(`노트북이 요청을 거절했어요 (${res.status})`);
  return res;
}

const KNOWN_MAX = 12;

/**
 * The laptop's address here. Every address that ever answered is tried at once (the laptop gets a
 * different one at home and at school), with the ones it reports now and its .local name.
 */
async function reach(quiet: boolean): Promise<string> {
  const c = conn!;
  const urls = [...new Set([c.url, ...(c.known ?? []), ...(c.alts ?? [])])];
  const ms = quiet ? 2500 : 6000;
  let won: { url: string; addresses?: string[] };
  try {
    won = await Promise.any(
      urls.map(async (url) => {
        const hello = (await (await call(url, '/api/hello', {}, ms)).json()) as { addresses?: string[] };
        return { url, addresses: hello.addresses };
      }),
    );
  } catch (e) {
    // A wrong code says so; anything else means no address answered.
    const wrong = (e as AggregateError).errors?.find((x) => x instanceof SyncError);
    if (wrong) throw wrong;
    throw new SyncError(
      '노트북에 연결하지 못했어요. 같은 와이파이인지, 노트북 서버가 켜져 있는지, 인증서를 설치하고 신뢰로 켰는지 확인하세요.',
    );
  }
  if (!VIEWER) {
    if (won.addresses?.length) c.alts = won.addresses;
    c.known = [won.url, ...(c.known ?? []).filter((u) => u !== won.url)].slice(0, KNOWN_MAX);
    c.url = won.url;
    saveConn();
  }
  return won.url;
}

// ---------- one sync ----------
export async function syncNow(quiet: boolean): Promise<boolean> {
  if (!conn || busy) return false;
  busy = true;
  lastTry = Date.now();
  showStatus();
  let changed = false;
  try {
    const base = await reach(quiet);
    await env.beforeSync();
    const reply = (await (
      await call(base, '/api/sync', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ device: deviceName(), lib: VIEWER ? undefined : libForSync() }),
      })
    ).json()) as SyncReply;
    changed = await applyLibrary(reply.lib);
    if (reply.make) env.makeChanged(await setJobs(reply.make));

    const localPdfs = new Set((await kvKeys('pdf:')).map((k) => k.slice(4)));
    const remotePdfs = new Set(reply.pdfs);
    const remoteImgs = new Set(reply.imgs);
    const open = env.openFps();
    const thumbs = new Set<Item>();
    let sent = 0;
    let got = 0;

    for (const item of lib.items.slice()) {
      const here = localPdfs.has(item.id);
      // PDF
      if (here && !remotePdfs.has(item.id) && !VIEWER) {
        const blob = await kvGet<Blob>('pdf:' + item.id);
        if (blob) {
          await call(base, `/api/pdf/${encodeURIComponent(item.id)}`, { method: 'PUT', body: blob }, 300_000);
          sent++;
        }
      } else if (!here && remotePdfs.has(item.id)) {
        const blob = await (await call(base, `/api/pdf/${encodeURIComponent(item.id)}`, {}, 300_000)).blob();
        await kvSet('pdf:' + item.id, new Blob([blob], { type: 'application/pdf' }));
        thumbs.add(item);
        got++;
      }
      // Handwriting
      const doc = await kvGet<{ updated?: number; pages?: Record<string, unknown> }>('ink:' + item.fp);
      const mine = doc?.updated ?? 0;
      const theirs = reply.inks[item.fp] ?? 0;
      if (mine > theirs && !VIEWER && doc) {
        for (const key of imageKeys(doc)) {
          if (remoteImgs.has(key)) continue;
          const b = await imageBlob(key);
          if (b) await call(base, `/api/img/${encodeURIComponent(key)}`, { method: 'PUT', body: b });
          remoteImgs.add(key);
        }
        await call(base, `/api/ink/${encodeURIComponent(item.fp)}`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(doc),
        });
        sent++;
      } else if (theirs > mine && !open.has(item.fp)) {
        const next = await (await call(base, `/api/ink/${encodeURIComponent(item.fp)}`)).json();
        for (const key of imageKeys(next)) {
          if (await kvGet('img:' + key)) continue;
          try {
            await kvSet('img:' + key, await (await call(base, `/api/img/${encodeURIComponent(key)}`)).blob());
          } catch {
            /* a missing picture only leaves a gap */
          }
        }
        await kvSet('ink:' + item.fp, next);
        thumbs.add(item);
        got++;
      }
    }
    for (const item of thumbs) await rebuildThumb(item).catch(() => {});
    changed ||= got > 0;
    conn!.last = Date.now();
    saveConn();
    // Answers, after our questions went up.
    const qa = await pullAnswers(base);
    // Study apps (③): files for this device, and the learning logs merged both ways.
    const studyIds = [...new Set(lib.courses.map((c) => c.study).filter((x): x is string => !!x))];
    if (studyIds.length) {
      const c = (p: string, i?: RequestInit, t?: number) => call(base, p, i, t);
      let apps = 0;
      try {
        apps = await syncStudyApps(c, new Set(studyIds), (t) => env.toast(t, 4000));
      } catch (e) {
        if (!quiet) env.toast(`학습앱을 다 받지 못했어요 (다음 동기화 때 이어서): ${(e as Error).message}`, 6000);
      }
      const grew = await syncStudyLogs(c, studyIds).catch(() => [] as string[]);
      if (apps || grew.length) env.studyChanged(grew, apps > 0);
    }
    const parts = [sent && `${sent}개 보냄`, got && `${got}개 받음`, qa.got && `질문 답 ${qa.got}개`].filter(Boolean);
    if (!quiet || parts.length) env.toast(parts.length ? `동기화 완료 · ${parts.join(', ')}` : '동기화 완료 · 바뀐 것 없음');
    if (makeActive()) watchMake();
    if (qa.waiting && !VIEWER) {
      if (qa.auto || qa.running) watchAnswers(base);
      else if (!quiet && qa.problem) env.toast(`답을 기다리는 질문 ${qa.waiting}개 · ${qa.problem}`, 6000);
    }
    return true;
  } catch (e) {
    if (!quiet) env.toast(e instanceof SyncError ? e.message : `동기화 실패: ${(e as Error).message}`, 6000);
    return false;
  } finally {
    busy = false;
    showStatus();
    env.afterSync(changed);
  }
}

// ---------- asking the laptop for one thing (only at home) ----------
/** POST JSON to the laptop; its {error} becomes the thrown message. */
async function laptopPost<T>(path: string, body: unknown, what: string, ms: number, signal?: AbortSignal): Promise<T> {
  if (!conn) throw new Error('노트북과 연결돼 있지 않아요 (서재 → 동기화)');
  let base: string;
  try {
    base = await reach(true);
  } catch (e) {
    if (e instanceof SyncError && /코드/.test(e.message)) throw e;
    throw new Error(`${what}는 집 와이파이에서 노트북에 연결돼 있을 때만 돼요`);
  }
  const headers = new Headers({ 'Content-Type': 'application/json' });
  if (conn.code) headers.set('Authorization', 'Bearer ' + conn.code);
  const timeout = AbortSignal.timeout(ms);
  const r = await fetch(base + path, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
    cache: 'no-store',
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  });
  const j = (await r.json().catch(() => ({}))) as T & { error?: string };
  if (!r.ok) throw new Error(j.error || `노트북이 거절했어요 (${r.status})`);
  return j;
}

/** One Claude call answered on the laptop (study-os "Claude에게 묻기", grading). */
export async function askLaptop(studyId: string, prompt: string, signal?: AbortSignal): Promise<string> {
  const j = await laptopPost<{ text?: string }>(`/api/study/${encodeURIComponent(studyId)}/ask`, { prompt }, 'Claude', 300_000, signal);
  if (!j.text) throw new Error('노트북이 답하지 못했어요');
  return j.text;
}

/** Ask the laptop to make a week's study material. */
export async function requestMake(courseId: string, week: string): Promise<Job> {
  const j = await laptopPost<{ job: Job; jobs: Job[] }>('/api/make', { courseId, week }, '학습자료 만들기', 20_000);
  env.makeChanged(await setJobs(j.jobs));
  watchMake();
  return j.job;
}

/** The laptop's latest job list (for a progress dialog); quietly nothing away from home. */
export async function refreshJobs(): Promise<void> {
  if (!conn) return;
  const base = await reach(true);
  const { jobs } = (await (await call(base, '/api/make', {}, 5000)).json()) as { jobs: Job[] };
  const finished = await setJobs(jobs);
  env.makeChanged(finished);
  if (finished.some((j) => j.status === 'done')) syncNow(true);
}

/** While the laptop works on a job: look every minute; a finished one brings the new app with a sync. */
let makeTimer: ReturnType<typeof setTimeout> | null = null;
function watchMake() {
  if (makeTimer) clearTimeout(makeTimer);
  makeTimer = setTimeout(async () => {
    makeTimer = null;
    if (!conn || !makeActive()) return;
    if (busy || document.visibilityState !== 'visible') return watchMake();
    try {
      const base = await reach(true);
      const { jobs } = (await (await call(base, '/api/make', {}, 10_000)).json()) as { jobs: Job[] };
      const finished = await setJobs(jobs);
      env.makeChanged(finished);
      if (finished.some((j) => j.status === 'done')) await syncNow(true);
    } catch {
      /* away from home: look again later */
    }
    if (makeActive()) watchMake();
  }, 60_000);
}
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && makeActive() && !makeTimer) watchMake();
});

// ---------- answers ----------
async function pullAnswers(base: string): Promise<QaReply['qa'] & { got: number }> {
  let r: QaReply;
  try {
    r = (await (await call(base, '/api/qa')).json()) as QaReply;
  } catch {
    return { waiting: 0, running: null, auto: false, problem: '', got: 0 };
  }
  const fps = new Set(lib.items.map((i) => i.fp));
  let got = 0;
  for (const [fp, t] of Object.entries(r.answers ?? {})) {
    if (!fps.has(fp)) continue;
    const mine = await loadAnswers(fp);
    if ((mine?.seen ?? 0) >= t) continue;
    const next = (await (await call(base, `/api/answers/${encodeURIComponent(fp)}`)).json()) as AnswerDoc;
    got += Object.keys(next.answers).filter((k) => !mine?.answers[k] || mine.answers[k].t !== next.answers[k].t).length;
    await putAnswers({ ...next, seen: t });
  }
  if (got) env.answersChanged();
  return { ...r.qa, got };
}

/** The laptop is answering right now: look again every 30 s for a while (only while the app is in front). */
let watching: ReturnType<typeof setTimeout> | null = null;
function watchAnswers(base: string, tries = 20) {
  if (watching) clearTimeout(watching);
  watching = setTimeout(async () => {
    watching = null;
    if (busy || document.visibilityState !== 'visible') return tries > 1 && watchAnswers(base, tries - 1);
    const qa = await pullAnswers(base);
    if (qa.got) env.toast(`질문 답이 왔어요 · ${qa.got}개`);
    if (qa.waiting && (qa.auto || qa.running) && tries > 1) watchAnswers(base, tries - 1);
  }, 30_000);
}

function deviceName() {
  if (VIEWER) return '노트북 보기';
  const ua = navigator.userAgent;
  if (/iPhone/.test(ua)) return '아이폰';
  if (/iPad/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1)) return '아이패드';
  return '브라우저';
}

function libForSync() {
  return {
    semesters: lib.semesters,
    courses: lib.courses,
    items: lib.items.map(({ id, name, courseId, fp, pages, added, week, u }) => ({ id, name, courseId, fp, pages, added, week, u })),
    deleted: lib.deleted ?? {},
  };
}

/** Take the laptop's merged library; keep what only matters on this device (opened, thumbnail). */
async function applyLibrary(remote: SyncReply['lib']): Promise<boolean> {
  const before = JSON.stringify(libForSync());
  const mine = new Map(lib.items.map((i) => [i.id, i]));
  const keep = new Set(remote.items.map((i) => i.id));
  const removed = lib.items.filter((i) => !keep.has(i.id));
  lib.semesters = remote.semesters;
  lib.courses = remote.courses;
  lib.deleted = remote.deleted;
  lib.items = remote.items.map((r) => {
    const m = mine.get(r.id);
    return { ...r, opened: m?.opened ?? 0, thumbAt: m?.thumbAt ?? 0 };
  });
  await saveLibrary();
  for (const it of removed) await dropItemData(it);
  return JSON.stringify(libForSync()) !== before;
}

function imageKeys(doc: unknown): string[] {
  const pages = (doc as { pages?: Record<string, unknown> })?.pages ?? {};
  const out: string[] = [];
  for (const p of Object.values(pages)) {
    if (p && !Array.isArray(p)) for (const im of (p as { i?: { blob: string }[] }).i ?? []) out.push(im.blob);
  }
  return out;
}
