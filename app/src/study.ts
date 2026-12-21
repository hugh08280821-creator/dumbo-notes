// study-os course apps inside Dumbo Notes (③).
//
// The laptop builds each course's app (<study-os>/dist/<id>/: static files with relative paths). On
// sync this device copies the files into Cache Storage (`dn-study-<id>`); the service worker serves
// them at <app>/study/<id>/…, so the app opens in a side pane even away from home. The laptop viewer
// gets them straight from the server at the same path. Being the same origin, the app's learning log
// (localStorage `study-os:<id>:log`) is ours to merge with the laptop's, and `window.dumboClaude`
// lends it Claude (answered on the laptop) for "Claude에게 묻기" and grading.
import { VIEWER } from './mode';
import { kvGet, kvSet } from './store';

export interface StudyApp {
  id: string;
  title: string;
  short: string;
  color: string;
  version: string;
  size: number;
  files: number;
  weeks: Record<string, string>;
}
interface FileEntry {
  p: string;
  s: number;
  m: number;
}
export interface StudyMeta {
  id: string;
  title: string;
  version: string | null; // null while a download is unfinished
  files: Record<string, string>; // path → "size:mtime" of what is in the cache
  weeks: Record<string, string>;
  size: number;
}

type Call = (path: string, init?: RequestInit, timeout?: number) => Promise<Response>;

export const studyUrl = (id: string, hash = '') =>
  new URL(`study/${encodeURIComponent(id)}/index.html${hash ? '#' + hash : ''}`, document.baseURI).href;
const fileUrl = (id: string, p: string) =>
  new URL(`study/${encodeURIComponent(id)}/${p.split('/').map(encodeURIComponent).join('/')}`, document.baseURI).href;
const cacheName = (id: string) => `dn-study-${id}`;

export const studyMeta = (id: string) => kvGet<StudyMeta>('study:' + id);

/**
 * Whether the copy here is whole. The browser may clear Cache Storage on its own (iPad Safari does when
 * space runs low) while our record of it stays: then forget the record, so the next sync fetches it all.
 */
async function cacheIntact(id: string, meta: StudyMeta | undefined): Promise<boolean> {
  if (!meta?.version) return false;
  const hit = await (await caches.open(cacheName(id))).match(fileUrl(id, 'index.html')).catch(() => undefined);
  if (hit) return true;
  await kvSet('study:' + id, { ...meta, version: null, files: {} });
  return false;
}

/** The app can be opened here: the laptop viewer always, this device once downloaded. */
export async function studyReady(id: string) {
  if (VIEWER) return true;
  if (!('caches' in window)) return false;
  return cacheIntact(id, await studyMeta(id));
}

// ---------- download ----------
/** Bring this device's copy of each app up to date. Returns how many apps changed. */
export async function syncStudyApps(call: Call, wanted: Set<string>, progress: (text: string) => void): Promise<number> {
  if (!VIEWER && !('caches' in window)) return 0;
  const { apps } = (await (await call('/api/study')).json()) as { apps: StudyApp[] };
  let changed = 0;
  for (const app of apps) {
    if (!wanted.has(app.id)) continue;
    if (VIEWER) {
      // The laptop's own view opens the files straight from the server: only the week map is needed.
      await kvSet('study:' + app.id, { id: app.id, title: app.title, version: app.version, files: {}, weeks: app.weeks, size: app.size });
      continue;
    }
    let old = await studyMeta(app.id);
    if (old?.version && !(await cacheIntact(app.id, old))) old = await studyMeta(app.id);
    if (old?.version === app.version) {
      if (JSON.stringify(old.weeks) !== JSON.stringify(app.weeks)) await kvSet('study:' + app.id, { ...old, weeks: app.weeks });
      continue;
    }
    const { files } = (await (await call(`/api/study/${encodeURIComponent(app.id)}/manifest`)).json()) as { files: FileEntry[] };
    const have = { ...(old?.files ?? {}) };
    const need = files.filter((f) => have[f.p] !== `${f.s}:${f.m}`);
    const cache = await caches.open(cacheName(app.id));
    const meta: StudyMeta = { id: app.id, title: app.title, version: null, files: have, weeks: app.weeks, size: app.size };
    let done = 0;
    let lastSave = Date.now();
    const total = need.length;
    const queue = need.slice();
    const worker = async () => {
      for (let f = queue.shift(); f; f = queue.shift()) {
        const r = await call(`/api/study/${encodeURIComponent(app.id)}/f/${f.p.split('/').map(encodeURIComponent).join('/')}`, {}, 120_000);
        const blob = await r.blob();
        await cache.put(
          new Request(fileUrl(app.id, f.p)),
          new Response(blob, { headers: { 'Content-Type': r.headers.get('Content-Type') ?? 'application/octet-stream' } }),
        );
        meta.files[f.p] = `${f.s}:${f.m}`;
        done++;
        if (done % 10 === 0 || done === total) progress(`학습앱 받는 중 · ${app.title} ${done}/${total}`);
        if (Date.now() - lastSave > 3000) {
          lastSave = Date.now();
          await kvSet('study:' + app.id, meta); // an interrupted download resumes from here
        }
      }
    };
    await Promise.all(Array.from({ length: 6 }, worker));
    const keep = new Set(files.map((f) => f.p));
    for (const p of Object.keys(meta.files)) {
      if (keep.has(p)) continue;
      await cache.delete(fileUrl(app.id, p));
      delete meta.files[p];
    }
    meta.version = app.version;
    await kvSet('study:' + app.id, meta);
    changed++;
  }
  return changed;
}

// ---------- learning log ----------
interface LogEvent {
  i: string;
  e: string;
  r?: unknown;
  t: number;
}
/** Merge each app's log with the laptop's. Returns the ids whose log here grew. */
export async function syncStudyLogs(call: Call, ids: string[]): Promise<string[]> {
  const grew: string[] = [];
  for (const id of ids) {
    const k = `study-os:${id}:log`;
    let local: LogEvent[] = [];
    try {
      local = JSON.parse(localStorage.getItem(k) || '[]');
    } catch {
      /* broken: the laptop's copy wins */
    }
    const r = (await (
      await call(`/api/study/${encodeURIComponent(id)}/log`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ log: local }),
      })
    ).json()) as { log: LogEvent[] };
    if (Array.isArray(r.log) && r.log.length > local.length) {
      localStorage.setItem(k, JSON.stringify(r.log));
      grew.push(id);
    }
  }
  return grew;
}

// ---------- Claude for the app (window.claude inside the frame) ----------
/**
 * study-os asks `window.claude.use('sample')` for a function (prompt, {signal, onText}) → {text}.
 * Ours sends the prompt to the laptop, which runs Claude Code: only at home.
 */
export function lendClaude(ask: (prompt: string, signal?: AbortSignal) => Promise<string>) {
  const sample = async (prompt: string, o: { signal?: AbortSignal; onText?: (x: { text: string }) => void } = {}) => {
    const text = await ask(prompt, o.signal);
    o.onText?.({ text });
    return { text };
  };
  (window as unknown as { dumboClaude: unknown }).dumboClaude = {
    use: async (name: string) => (name === 'sample' ? sample : null),
  };
}

// ---------- the 학습앱 tab of the library ----------
export interface StudyCard {
  title: string;
  short: string;
  color: string;
  term: string;
  read: number; // sections read
  sections: number;
  exam: { label: string; days: number } | null; // the next one
}

/** What a card in the 학습앱 tab shows, from the app's own course.json and this device's learning log. */
export async function studyCard(id: string): Promise<StudyCard | null> {
  let course: {
    title?: string | Record<string, string>;
    short?: string;
    color?: string;
    term?: string;
    counts?: { sections?: number };
    exams?: { label: string; date: string }[];
  };
  try {
    const url = fileUrl(id, 'data/course.json');
    const r = VIEWER ? await fetch(url) : await (await caches.open(cacheName(id))).match(url);
    if (!r?.ok) return null;
    course = await r.json();
  } catch {
    return null;
  }
  const title = typeof course.title === 'string' ? course.title : (course.title?.ko ?? Object.values(course.title ?? {})[0] ?? id);
  const read = new Set<string>();
  try {
    for (const ev of JSON.parse(localStorage.getItem(`study-os:${id}:log`) || '[]') as { i: string; e: string }[])
      if (ev.e === 'read' && ev.i.startsWith('s:')) read.add(ev.i);
  } catch {
    /* no log yet */
  }
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const exam = (course.exams ?? [])
    .map((e) => ({ label: e.label, days: Math.round((new Date(e.date + 'T00:00:00').getTime() - today.getTime()) / 86400000) }))
    .filter((e) => Number.isFinite(e.days) && e.days >= 0)
    .sort((a, b) => a.days - b.days)[0];
  return {
    title,
    short: course.short ?? '',
    color: course.color ?? '',
    term: course.term ?? '',
    read: read.size,
    sections: course.counts?.sections ?? 0,
    exam: exam ?? null,
  };
}
