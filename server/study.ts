// study-os course apps inside Dumbo Notes.
//
// study-os (one engine, one app per course) builds each course into <study-os>/dist/<id>/: plain
// static files that fetch their data with relative paths. This server hands those files to the
// iPad on sync (it keeps them in a cache its service worker serves at /dumbo-notes/study/<id>/), serves
// them directly to the laptop viewer, merges the learning log the app keeps in localStorage, and
// answers the app's "Claude에게 묻기" / grading calls with Claude Code on this laptop.
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { HOME, log } from './config.ts';
import { cleanEnv, findClaude, run } from './qa.ts';

const LOG_DIR = path.join(HOME, 'study');
const ASK_DIR = path.join(HOME, 'ask-work');
const SKIP = new Set(['_smoke']);

export interface StudyApp {
  id: string;
  title: string;
  short: string;
  color: string;
  term: string;
  built: string;
  version: string; // changes whenever any file changes
  size: number;
  files: number;
  home: string | null; // the course folder whose study-app/ this is (null: it lives inside study-os)
  semester: string; // for apps without a home: the semester to show them under
  weeks: Record<string, string>; // week folder → unit id (from ingest.json)
}

export interface FileEntry {
  p: string; // path inside the app, with /
  s: number;
  m: number;
}

const safeId = (id: string) => /^[\w.-]{1,80}$/.test(id) && !id.startsWith('.');

export class Study {
  so: string;
  constructor(so: string) {
    this.so = so;
  }

  private dist(id: string) {
    return path.join(this.so, 'dist', id);
  }

  /** id → folder with course.yaml, for apps that live outside study-os/courses. */
  private registry(): Record<string, string> {
    const f = path.join(this.so, 'registry.yaml');
    if (!existsSync(f)) return {};
    const out: Record<string, string> = {};
    let inCourses = false;
    for (const line of readFileSync(f, 'utf8').split(/\r?\n/)) {
      if (/^courses:\s*(\{\s*\})?\s*$/.test(line)) {
        inCourses = true;
        continue;
      }
      if (/^\S/.test(line)) inCourses = false;
      const m = inCourses && line.match(/^\s+["']?([\w.-]+)["']?\s*:\s*["']?(.+?)["']?\s*$/);
      if (m) out[m[1]] = m[2];
    }
    return out;
  }

  manifest(id: string): FileEntry[] {
    const root = this.dist(id);
    const out: FileEntry[] = [];
    const walk = (dir: string, rel: string) => {
      for (const f of readdirSync(dir, { withFileTypes: true })) {
        if (f.name.startsWith('.') || (!rel && SKIP.has(f.name))) continue;
        const r = rel ? `${rel}/${f.name}` : f.name;
        if (f.isDirectory()) walk(path.join(dir, f.name), r);
        else {
          const st = statSync(path.join(dir, f.name));
          out.push({ p: r, s: st.size, m: Math.round(st.mtimeMs) });
        }
      }
    };
    if (existsSync(root)) walk(root, '');
    return out.sort((a, b) => (a.p < b.p ? -1 : 1));
  }

  private cached: { t: number; apps: StudyApp[] } | null = null;
  /** Forget the list (an app was just built). */
  refresh() {
    this.cached = null;
  }
  /** The built apps (walking every file takes a few hundred ms: a sync asks twice, so keep it a moment). */
  list(): StudyApp[] {
    if (this.cached && Date.now() - this.cached.t < 20_000) return this.cached.apps;
    const apps = this.scan();
    this.cached = { t: Date.now(), apps };
    return apps;
  }

  private scan(): StudyApp[] {
    const distDir = path.join(this.so, 'dist');
    if (!existsSync(distDir)) return [];
    const reg = this.registry();
    const out: StudyApp[] = [];
    for (const id of readdirSync(distDir)) {
      if (id === 'example' || !safeId(id)) continue;
      const cj = path.join(distDir, id, 'data', 'course.json');
      if (!existsSync(cj) || !existsSync(path.join(distDir, id, 'index.html'))) continue;
      try {
        const c = JSON.parse(readFileSync(cj, 'utf8'));
        const files = this.manifest(id);
        const version = createHash('sha1')
          .update(files.map((f) => `${f.p}:${f.s}:${f.m}`).join('\n'))
          .digest('hex')
          .slice(0, 16);
        // Where its study-app/ is: a course folder (registry) or study-os/courses/<id>.
        const regDir = reg[id] ? path.resolve(this.so, reg[id]) : null;
        const appDir = regDir ?? path.join(this.so, 'courses', id);
        const home = regDir && path.basename(regDir) === 'study-app' ? path.dirname(regDir) : null;
        let weeks: Record<string, string> = {};
        try {
          const ing = JSON.parse(readFileSync(path.join(appDir, 'ingest.json'), 'utf8'));
          weeks = Object.fromEntries(
            Object.entries((ing.weeks ?? {}) as Record<string, { unit?: string }>)
              .filter(([, w]) => w.unit)
              .map(([name, w]) => [name, w.unit!]),
          );
        } catch {
          /* no ingest record */
        }
        const title = typeof c.title === 'object' ? (c.title.ko ?? c.title.en ?? id) : (c.title ?? id);
        out.push({
          id,
          title,
          short: c.short ?? '',
          color: c.color ?? '#2f6fec',
          term: c.term ?? '',
          built: c.built ?? '',
          version,
          size: files.reduce((n, f) => n + f.s, 0),
          files: files.length,
          home,
          semester: path.basename(path.dirname(path.resolve(this.so))) || c.term || '이전 학기',
          weeks,
        });
      } catch (e) {
        log('학습앱을 읽지 못했어요', id, (e as Error).message);
      }
    }
    return out;
  }

  /** A file of an app, or null. index.html gets the line that lends it Dumbo's Claude. */
  async file(id: string, rel: string): Promise<{ data: Buffer; type: string } | null> {
    if (!safeId(id)) return null;
    const root = this.dist(id);
    const parts = rel.split('/').filter(Boolean);
    if (!parts.length || parts.some((p) => p === '..' || p.startsWith('.')) || SKIP.has(parts[0])) return null;
    const f = path.join(root, ...parts);
    if (!f.startsWith(root + path.sep) || !existsSync(f) || !statSync(f).isFile()) return null;
    let data = await fs.readFile(f);
    if (rel === 'index.html') {
      const shim =
        '<script>try{if(parent!==window&&parent.dumboClaude)window.claude=parent.dumboClaude}catch(e){}</script>';
      data = Buffer.from(data.toString('utf8').replace(/<head>/i, (h) => h + shim));
    }
    return { data, type: TYPES[path.extname(f).toLowerCase()] ?? 'application/octet-stream' };
  }

  // ---------- learning log (append-only events, merged from every device) ----------
  private logFile(id: string) {
    return path.join(LOG_DIR, id + '.json');
  }
  async readLog(id: string): Promise<LogEvent[]> {
    try {
      return (JSON.parse(await fs.readFile(this.logFile(id), 'utf8')) as { log: LogEvent[] }).log ?? [];
    } catch {
      return [];
    }
  }
  /** Add a device's events; returns the merged log. */
  async mergeLog(id: string, events: LogEvent[]): Promise<LogEvent[]> {
    const mine = await this.readLog(id);
    const seen = new Set(mine.map(key));
    let added = 0;
    for (const ev of events) {
      if (!ev || typeof ev.i !== 'string' || typeof ev.e !== 'string' || typeof ev.t !== 'number') continue;
      const k = key(ev);
      if (seen.has(k)) continue;
      seen.add(k);
      mine.push(ev);
      added++;
    }
    if (added) {
      mine.sort((a, b) => a.t - b.t);
      await fs.mkdir(LOG_DIR, { recursive: true });
      const f = this.logFile(id);
      await fs.writeFile(f + '.tmp', JSON.stringify({ v: 1, log: mine }));
      await fs.rename(f + '.tmp', f);
    }
    return mine;
  }

  // ---------- "Claude에게 묻기" and grading, answered by Claude Code here ----------
  async ask(prompt: string): Promise<string> {
    const claude = await findClaude();
    if (!claude) throw new Error('노트북에 Claude Code가 없어요');
    await fs.mkdir(ASK_DIR, { recursive: true });
    const r = await run(claude, ['-p', '--output-format', 'json', '--max-turns', '3'], {
      cwd: ASK_DIR,
      input: prompt,
      env: cleanEnv(),
      timeout: 4 * 60_000,
    });
    let res: { is_error?: boolean; result?: string } = {};
    try {
      res = JSON.parse(r.out.trim().split(/\r?\n/).pop() ?? '{}');
    } catch {
      throw new Error('Claude를 실행하지 못했어요');
    }
    if (res.is_error || !res.result) {
      const msg = res.result || r.err.slice(-300) || '빈 답';
      throw new Error(/auth|log ?in/i.test(msg) ? '노트북에서 Claude Code 로그인이 필요해요' : msg);
    }
    return res.result;
  }
}

export interface LogEvent {
  i: string;
  e: string;
  r?: unknown;
  t: number;
}
const key = (ev: LogEvent) => `${ev.i}|${ev.e}|${ev.t}|${JSON.stringify(ev.r ?? null)}`;

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.ttf': 'font/ttf',
  '.wasm': 'application/wasm',
  '.pdf': 'application/pdf',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
};
