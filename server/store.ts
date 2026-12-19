// The laptop's copy of the library and the lecture files.
//
// Folders under the root (one per semester and course, like the library; a course folder is
// also a study-os course folder, whose sub-folders are weeks):
//   <root>\<학기>\<과목>\<N주차>\<강의>.pdf                  the lecture
//   <root>\<학기>\<과목>\<N주차>\<강의> (필기).pdf           the PDF with the handwriting drawn in
//   <root>\<학기>\<과목>\<N주차>\.dumbo\<강의>.dumbo.json   its handwriting, as the app saves it
//   <root>\미분류\…                                         lectures not in a course
// Slide decks put in a week folder go to the iPad by themselves; other PDFs (homework, past
// exams…) only when picked on the laptop page. Files are only moved when they are lectures.
//
// Sync is record by record, the newer change wins (`u` = last change time). Deleting a
// lecture on the iPad keeps its files here; it is only not offered to the iPad again
// (unless the PDF file here is changed afterwards).
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { IMG_DIR, log, STATE_FILE } from './config.ts';
import { flatten, hasInk, type InkDoc } from './flatten.ts';
import { weekName, weekNo } from '../app/src/weeks.ts';

export interface Semester {
  id: string;
  name: string;
  start?: string; // first day of classes, YYYY-MM-DD (for week numbers)
  u?: number;
}
export interface Course {
  id: string;
  semesterId: string;
  name: string;
  study?: string; // study-os course id: its study app opens from this course
  u?: number;
}
export interface Item {
  id: string;
  name: string;
  courseId: string | null;
  fp: string;
  pages: number;
  added: number;
  week?: string; // week folder, e.g. "3주차"
  u?: number;
}
export interface Lib {
  semesters: Semester[];
  courses: Course[];
  items: Item[];
  deleted: Record<string, number>; // id → when it was deleted
}
interface FileEntry {
  fp: string;
  pdf: string; // paths relative to the root, '/'-separated
  ink?: string;
  flat?: string;
  inkUpdated?: number;
  gone?: number; // the lecture was deleted on the iPad at this time; files stay
}
interface State {
  v: 1;
  lib: Lib;
  files: Record<string, FileEntry>;
  dirs: Record<string, string>; // semester/course id → its folder (relative)
  fpCache: Record<string, { size: number; mtime: number; fp: string; pages: number; kind?: string }>;
  picked?: Record<string, number>; // non-slide PDFs the student chose to send to the iPad
  lastSync?: { at: number; device: string };
}

const UNFILED = '미분류';
const FLAT_SUFFIX = ' (필기).pdf';
const INK_SUFFIX = '.dumbo.json';
const INK_DIR = '.dumbo';
// Not weeks: study-os's own folders and anything hidden.
const NOT_WEEK = new Set(['study-app', 'node_modules', '__pycache__']);
const isWeekDir = (name: string) => !NOT_WEEK.has(name) && !/^[._~]/.test(name);

export interface Candidate {
  rel: string;
  kind: string;
  sem: string;
  course: string;
  week: string;
}

export class Store {
  st: State = { v: 1, lib: { semesters: [], courses: [], items: [], deleted: {} }, files: {}, dirs: {}, fpCache: {} };
  private queue: Promise<unknown> = Promise.resolve();
  others: Candidate[] = []; // PDFs in week folders that are not sent to the iPad (from the last scan)
  private flatTimers = new Map<string, NodeJS.Timeout>();

  root: string;
  constructor(root: string) {
    this.root = root;
  }

  async load() {
    if (existsSync(STATE_FILE)) this.st = { ...this.st, ...JSON.parse(await fs.readFile(STATE_FILE, 'utf8')) };
    await fs.mkdir(this.root, { recursive: true });
  }

  private async save() {
    const tmp = STATE_FILE + '.tmp';
    await fs.writeFile(tmp, JSON.stringify(this.st));
    await fs.rename(tmp, STATE_FILE);
  }

  /** One change at a time: requests from two devices never interleave. */
  run<T>(fn: () => Promise<T>): Promise<T> {
    const p = this.queue.then(fn, fn);
    this.queue = p.catch(() => {});
    return p;
  }

  // ---------- paths ----------
  abs(rel: string) {
    return path.join(this.root, ...rel.split('/'));
  }
  private semester(id: string) {
    return this.st.lib.semesters.find((s) => s.id === id);
  }
  private course(id: string | null) {
    return id ? this.st.lib.courses.find((c) => c.id === id) : undefined;
  }
  private semDir(s: Semester) {
    return safe(s.name);
  }
  private courseDir(c: Course) {
    const s = this.semester(c.semesterId);
    return s ? `${this.semDir(s)}/${safe(c.name)}` : null;
  }
  /** Week folder of a lecture: the one chosen on the iPad, else from the day it was added. */
  weekOf(item: Item) {
    if (item.week) return item.week;
    const c = this.course(item.courseId);
    return weekName(weekNo(item.added, c ? this.semester(c.semesterId)?.start : undefined));
  }
  /** Folder a lecture belongs in now. */
  private itemDir(item: Item) {
    const c = this.course(item.courseId);
    const cd = c && this.courseDir(c);
    return cd ? `${cd}/${safe(this.weekOf(item))}` : UNFILED;
  }
  private sidecars(pdfRel: string) {
    const dir = path.posix.dirname(pdfRel);
    const base = path.posix.basename(pdfRel).replace(/\.pdf$/i, '');
    return { ink: `${dir}/${INK_DIR}/${base}${INK_SUFFIX}`, flat: `${dir}/${base}${FLAT_SUFFIX}` };
  }

  /** A course's folder on this laptop (it may not exist yet). */
  courseAbs(c: Course) {
    const d = this.courseDir(c);
    return d ? this.abs(d) : null;
  }

  /**
   * Attach study-os apps to the library: a course whose folder holds `study-app/` with that id gets
   * `study`; apps that live elsewhere (the study-os folder itself, e.g. last semester) get a course of
   * their own, unless the student deleted it. Returns whether the library changed.
   */
  linkStudy(apps: { id: string; title: string; home: string | null; semester: string }[]) {
    const L = this.st.lib;
    const deleted = L.deleted ?? {};
    const now = Date.now();
    let changed = false;
    for (const a of apps) {
      let c = L.courses.find((x) => x.study === a.id) ?? L.courses.find((x) => x.id === `so-${a.id}`);
      const same = (p: string | null) => !!p && !!a.home && path.resolve(p).toLowerCase() === path.resolve(a.home).toLowerCase();
      if (!c && a.home) c = L.courses.find((x) => same(this.courseAbs(x)));
      if (c) {
        if (c.study !== a.id) {
          c.study = a.id;
          c.u = now;
          changed = true;
        }
        continue;
      }
      if (a.home) continue; // its course folder is not in the library yet
      const sid = `so-sem-${a.semester}`;
      const cid = `so-${a.id}`;
      if (deleted[cid]) continue;
      if (!L.semesters.some((x) => x.id === sid) && !deleted[sid]) {
        const byName = L.semesters.find((x) => x.name === a.semester);
        if (!byName) L.semesters.push({ id: sid, name: a.semester, u: now });
      }
      const sem = L.semesters.find((x) => x.id === sid) ?? L.semesters.find((x) => x.name === a.semester);
      if (!sem) continue;
      L.courses.push({ id: cid, semesterId: sem.id, name: a.title, study: a.id, u: now });
      changed = true;
    }
    return changed;
  }

  /** Where a lecture's files are, for answering its questions. */
  lecture(id: string) {
    const item = this.item(id);
    const fe = this.st.files[id];
    if (!item || !fe || fe.gone) return null;
    const c = this.course(item.courseId);
    const s = c ? this.semester(c.semesterId) : undefined;
    const cd = c && this.courseDir(c);
    return {
      item,
      pdf: this.abs(fe.pdf),
      ink: fe.ink ? this.abs(fe.ink) : null,
      flat: fe.flat ? this.abs(fe.flat) : null,
      inkUpdated: fe.inkUpdated ?? 0,
      weekDir: path.dirname(this.abs(fe.pdf)),
      courseDir: cd ? this.abs(cd) : null,
      semester: s?.name ?? '',
      course: c?.name ?? '',
      week: c ? this.weekOf(item) : '',
    };
  }

  // ---------- what the devices see ----------
  live(): Item[] {
    return this.st.lib.items;
  }
  summary() {
    const files = this.st.files;
    return {
      lib: this.st.lib,
      pdfs: this.live()
        .filter((i) => files[i.id] && !files[i.id].gone && existsSync(this.abs(files[i.id].pdf)))
        .map((i) => i.id),
      inks: Object.fromEntries(
        this.live()
          .filter((i) => files[i.id]?.ink && files[i.id].inkUpdated)
          .map((i) => [i.fp, files[i.id].inkUpdated!]),
      ),
    };
  }

  // ---------- sync ----------
  /** Merge a device's library into ours; the newer version of each record wins. */
  merge(remote: Partial<Lib>) {
    const L = this.st.lib;
    for (const [id, t] of Object.entries(remote.deleted ?? {})) L.deleted[id] = Math.max(L.deleted[id] ?? 0, t);
    const pick = <T extends { id: string; u?: number }>(mine: T[], theirs: T[] | undefined, clean: (r: T) => T): T[] => {
      const m = new Map(mine.map((r) => [r.id, r]));
      for (const r of theirs ?? []) {
        const cur = m.get(r.id);
        if (!cur || (r.u ?? 0) > (cur.u ?? 0)) m.set(r.id, clean(r));
      }
      return [...m.values()].filter((r) => !((L.deleted[r.id] ?? -1) >= (r.u ?? 0)));
    };
    L.semesters = pick(L.semesters, remote.semesters, ({ id, name, start, u }) => ({ id, name, start, u }));
    L.courses = pick(L.courses, remote.courses, ({ id, semesterId, name, study, u }) => ({ id, semesterId, name, study, u }));
    L.items = pick(L.items, remote.items, ({ id, name, courseId, fp, pages, added, week, u }) => ({ id, name, courseId, fp, pages, added, week, u }));
    // The same PDF added on both sides before a sync: keep one lecture.
    const byFp = new Map<string, Item>();
    const now = Date.now();
    for (const it of L.items.slice().sort((a, b) => Number(!!this.st.files[b.id]) - Number(!!this.st.files[a.id]) || a.added - b.added)) {
      if (byFp.has(it.fp)) L.deleted[it.id] = Math.max(now, (it.u ?? 0) + 1);
      else byFp.set(it.fp, it);
    }
    L.items = L.items.filter((i) => !(L.deleted[i.id] >= (i.u ?? 0)));
    // Deleted on a device: keep the files, remember not to re-add them.
    for (const [id, fe] of Object.entries(this.st.files)) {
      if (!fe.gone && L.deleted[id] && !L.items.some((i) => i.id === id)) fe.gone = L.deleted[id];
    }
  }

  /** Move folders and files to where the library says they belong (renames, moves). */
  async arrange() {
    const L = this.st.lib;
    const { dirs } = this.st;
    const moveDir = async (id: string, want: string) => {
      const had = dirs[id];
      if (!had || had === want) return;
      if (!existsSync(this.abs(had))) return void delete dirs[id];
      if (existsSync(this.abs(want))) return; // never merge into a folder that is already there
      try {
        await fs.mkdir(path.dirname(this.abs(want)), { recursive: true });
        await fs.rename(this.abs(had), this.abs(want));
        log('폴더 이름 바꿈', had, '→', want);
        this.rewrite(had, want);
      } catch (e) {
        log('폴더 이름을 못 바꿨어요 (열려 있는 파일?)', had, e);
      }
    };
    for (const s of L.semesters) await moveDir(s.id, this.semDir(s));
    for (const c of L.courses) {
      const want = this.courseDir(c);
      if (want) await moveDir(c.id, want);
    }
    for (const it of L.items) {
      const fe = this.st.files[it.id];
      if (!fe || fe.gone) continue;
      const dir = this.itemDir(it);
      const cur = fe.pdf;
      if (path.posix.dirname(cur) === dir && path.posix.basename(cur, '.pdf') === safe(it.name)) continue;
      if (!existsSync(this.abs(cur))) continue;
      const dest = this.freeName(dir, safe(it.name), it.id);
      try {
        await this.movePdf(it.id, dest);
        await this.removeIfEmpty(path.posix.dirname(cur) + '/' + INK_DIR);
        await this.removeIfEmpty(path.posix.dirname(cur));
      } catch (e) {
        log('파일을 못 옮겼어요', cur, e);
      }
    }
  }

  /** A folder this server made and emptied (an old 필기 folder, a week folder left behind). */
  private async removeIfEmpty(rel: string) {
    if (!rel || rel === '.' || !rel.includes('/')) return;
    try {
      if ((await fs.readdir(this.abs(rel))).length === 0) await fs.rmdir(this.abs(rel));
    } catch {
      /* not there, or not empty */
    }
  }

  /** "<dir>/<base>.pdf", or "<base> (2).pdf"… if another file already has that name. */
  private freeName(dir: string, base: string, id: string) {
    for (let n = 1; ; n++) {
      const rel = `${dir}/${n === 1 ? base : `${base} (${n})`}.pdf`;
      const owner = Object.entries(this.st.files).find(([, fe]) => !fe.gone && fe.pdf === rel)?.[0];
      if (owner === id) return rel;
      if (!owner && !existsSync(this.abs(rel))) return rel;
    }
  }

  private async movePdf(id: string, dest: string) {
    const fe = this.st.files[id];
    const from = this.sidecars(fe.pdf);
    const to = this.sidecars(dest);
    await fs.mkdir(path.dirname(this.abs(dest)), { recursive: true });
    await fs.rename(this.abs(fe.pdf), this.abs(dest));
    for (const k of ['ink', 'flat'] as const) {
      const src = fe[k] ?? from[k];
      if (existsSync(this.abs(src))) {
        await fs.mkdir(path.dirname(this.abs(to[k])), { recursive: true });
        await fs.rename(this.abs(src), this.abs(to[k])).catch((e) => log('옮기지 못함', src, e));
        fe[k] = to[k];
      }
    }
    const c = this.st.fpCache[fe.pdf];
    if (c) {
      this.st.fpCache[dest] = c;
      delete this.st.fpCache[fe.pdf];
    }
    log('옮김', fe.pdf, '→', dest);
    fe.pdf = dest;
  }

  private rewrite(from: string, to: string) {
    const fix = (p: string) => (p === from ? to : p.startsWith(from + '/') ? to + p.slice(from.length) : p);
    for (const fe of Object.values(this.st.files)) {
      fe.pdf = fix(fe.pdf);
      if (fe.ink) fe.ink = fix(fe.ink);
      if (fe.flat) fe.flat = fix(fe.flat);
    }
    for (const k of Object.keys(this.st.dirs)) this.st.dirs[k] = fix(this.st.dirs[k]);
    this.st.fpCache = Object.fromEntries(Object.entries(this.st.fpCache).map(([k, v]) => [fix(k), v]));
  }

  // ---------- PDFs put in the folders on the laptop ----------
  /**
   * Look through <학기>\<과목>\<주차>\ (and 미분류\) for PDFs the library doesn't know yet, or that
   * moved. Slide decks become lectures by themselves; other PDFs only once picked.
   */
  async scan(info: (abs: string) => Promise<{ fp: string; pages: number; kind: string }>) {
    const found: { rel: string; sem: string | null; course: string | null; week: string | null }[] = [];
    const list = async (rel: string) => {
      try {
        return await fs.readdir(this.abs(rel), { withFileTypes: true });
      } catch {
        return [];
      }
    };
    const pdfsIn = async (dir: string, sem: string | null, course: string | null, week: string | null) => {
      for (const f of await list(dir)) {
        if (f.isFile() && /\.pdf$/i.test(f.name) && !f.name.endsWith(FLAT_SUFFIX) && !f.name.startsWith('~$')) {
          found.push({ rel: `${dir}/${f.name}`, sem, course, week });
        }
      }
    };
    for (const s of await list('')) {
      if (!s.isDirectory() || /^[._~]/.test(s.name) || s.name === 'node_modules') continue;
      if (s.name === UNFILED) {
        await pdfsIn(UNFILED, null, null, null);
        continue;
      }
      for (const c of await list(s.name)) {
        if (!c.isDirectory() || /^[._~]/.test(c.name)) continue;
        for (const w of await list(`${s.name}/${c.name}`)) {
          if (w.isDirectory() && isWeekDir(w.name)) await pdfsIn(`${s.name}/${c.name}/${w.name}`, s.name, c.name, w.name);
        }
      }
    }
    const tracked = new Set(
      Object.values(this.st.files)
        .filter((fe) => !fe.gone)
        .map((fe) => fe.pdf),
    );
    const picked = (this.st.picked ??= {});
    const others: Candidate[] = [];
    let changed = false;
    for (const f of found) {
      if (tracked.has(f.rel)) continue;
      const abs = this.abs(f.rel);
      let st;
      try {
        st = await fs.stat(abs);
      } catch {
        continue;
      }
      let meta = this.st.fpCache[f.rel];
      if (!meta || meta.size !== st.size || meta.mtime !== st.mtimeMs || !meta.kind) {
        try {
          meta = { size: st.size, mtime: st.mtimeMs, ...(await info(abs)) };
        } catch (e) {
          log('PDF를 읽지 못했어요', f.rel, (e as Error).message);
          continue;
        }
        this.st.fpCache[f.rel] = meta;
      }
      const base = path.posix.basename(f.rel).replace(/\.pdf$/i, '');
      const live = this.st.lib.items.find((i) => i.fp === meta.fp);
      const now = Date.now();
      if (live) {
        const fe = this.st.files[live.id];
        if (fe && !fe.gone && existsSync(this.abs(fe.pdf))) continue; // just a copy of a lecture we have
        // Moved or renamed in Explorer (or we never had the file): follow it.
        const ent: FileEntry = fe ?? { fp: meta.fp, pdf: f.rel };
        if (fe) {
          const old = this.sidecars(fe.pdf);
          const nu = this.sidecars(f.rel);
          for (const k of ['ink', 'flat'] as const) {
            const src = fe[k] ?? old[k];
            if (existsSync(this.abs(src)) && !existsSync(this.abs(nu[k]))) {
              await fs.mkdir(path.dirname(this.abs(nu[k])), { recursive: true });
              await fs.rename(this.abs(src), this.abs(nu[k])).catch(() => {});
            }
            if (existsSync(this.abs(nu[k]))) ent[k] = nu[k];
          }
        }
        ent.pdf = f.rel;
        delete ent.gone;
        this.st.files[live.id] = ent;
        const courseId = f.sem && f.course ? this.courseFor(f.sem, f.course) : null;
        Object.assign(live, { name: base, courseId, week: f.week ?? undefined, u: now });
        log('옮겨진 강의를 찾음', f.rel);
        changed = true;
        continue;
      }
      const old = Object.values(this.st.files).find((fe) => fe.gone && fe.fp === meta.fp);
      if (old && st.mtimeMs <= old.gone!) continue; // deleted on the iPad; the file stays here only
      if (meta.kind !== 'slides' && !picked[f.rel] && f.week) {
        others.push({ rel: f.rel, kind: meta.kind ?? 'doc', sem: f.sem!, course: f.course!, week: f.week });
        continue;
      }
      const courseId = f.sem && f.course ? this.courseFor(f.sem, f.course) : null;
      const item: Item = {
        id: randomUUID(), name: base, courseId, fp: meta.fp, pages: meta.pages, added: now, week: f.week ?? undefined, u: now,
      };
      this.st.lib.items.push(item);
      const ent: FileEntry = { fp: meta.fp, pdf: f.rel };
      const side = this.sidecars(f.rel);
      if (existsSync(this.abs(side.ink))) {
        ent.ink = side.ink;
        ent.inkUpdated = (JSON.parse(await fs.readFile(this.abs(side.ink), 'utf8')) as InkDoc).updated ?? now;
      }
      if (existsSync(this.abs(side.flat))) ent.flat = side.flat;
      this.st.files[item.id] = ent;
      log('새 강의', f.rel);
      changed = true;
    }
    this.others = others;
    return changed;
  }

  /** The student chose to send this PDF (homework, past exam…) to the iPad too. */
  pick(rel: string) {
    if (!this.others.some((o) => o.rel === rel)) return false;
    (this.st.picked ??= {})[rel] = Date.now();
    return true;
  }

  /** Semester + course for a folder pair, made if they don't exist. */
  private courseFor(semFolder: string, courseFolder: string): string {
    const L = this.st.lib;
    const now = Date.now();
    const dirOf = `${semFolder}/${courseFolder}`;
    let c = L.courses.find((x) => this.st.dirs[x.id] === dirOf) ?? L.courses.find((x) => this.courseDir(x) === dirOf);
    if (c) {
      this.st.dirs[c.id] = dirOf;
      return c.id;
    }
    let s = L.semesters.find((x) => this.st.dirs[x.id] === semFolder) ?? L.semesters.find((x) => this.semDir(x) === semFolder);
    if (!s) {
      s = { id: randomUUID(), name: semFolder, u: now };
      L.semesters.push(s);
    }
    this.st.dirs[s.id] = semFolder;
    c = { id: randomUUID(), semesterId: s.id, name: courseFolder, u: now };
    L.courses.push(c);
    this.st.dirs[c.id] = dirOf;
    return c.id;
  }

  /** Remember the folders of every semester/course that has lectures here (for renames later). */
  private noteDirs() {
    for (const it of this.st.lib.items) {
      const fe = this.st.files[it.id];
      const c = this.course(it.courseId);
      if (!fe || fe.gone || !c) continue;
      const cd = this.courseDir(c);
      if (cd && fe.pdf.startsWith(cd + '/') && existsSync(this.abs(cd))) {
        this.st.dirs[c.id] = cd;
        this.st.dirs[c.semesterId] = cd.split('/')[0];
      }
    }
  }

  async finish() {
    this.noteDirs();
    await this.save();
  }

  // ---------- files from / to devices ----------
  item(id: string) {
    return this.st.lib.items.find((i) => i.id === id);
  }
  itemByFp(fp: string) {
    return this.st.lib.items.find((i) => i.fp === fp);
  }

  pdfPath(id: string): string | null {
    const fe = this.st.files[id];
    return fe && !fe.gone && existsSync(this.abs(fe.pdf)) ? this.abs(fe.pdf) : null;
  }

  async putPdf(item: Item, data: Uint8Array) {
    const fe = this.st.files[item.id];
    const rel = fe && !fe.gone ? fe.pdf : this.freeName(this.itemDir(item), safe(item.name), item.id);
    await fs.mkdir(path.dirname(this.abs(rel)), { recursive: true });
    await fs.writeFile(this.abs(rel), data);
    const st = await fs.stat(this.abs(rel));
    this.st.fpCache[rel] = { size: st.size, mtime: st.mtimeMs, fp: item.fp, pages: item.pages };
    this.st.files[item.id] = { ...(fe && !fe.gone ? fe : {}), fp: item.fp, pdf: rel };
    log('PDF 받음', rel);
    this.scheduleFlat(item.id);
  }

  inkPath(item: Item): string | null {
    const fe = this.st.files[item.id];
    return fe?.ink && existsSync(this.abs(fe.ink)) ? this.abs(fe.ink) : null;
  }

  async putInk(item: Item, doc: InkDoc) {
    let fe = this.st.files[item.id];
    if (!fe || fe.gone) {
      fe = { fp: item.fp, pdf: this.freeName(this.itemDir(item), safe(item.name), item.id) };
      this.st.files[item.id] = fe;
    }
    fe.ink = this.sidecars(fe.pdf).ink;
    await fs.mkdir(path.dirname(this.abs(fe.ink)), { recursive: true });
    await fs.writeFile(this.abs(fe.ink), JSON.stringify(doc));
    fe.inkUpdated = doc.updated ?? Date.now();
    this.scheduleFlat(item.id);
  }

  imgPath(key: string) {
    if (!/^[\w-]{6,80}$/.test(key)) return null;
    return path.join(IMG_DIR, key);
  }
  async imageKeys() {
    return (await fs.readdir(IMG_DIR).catch(() => [] as string[])).filter((k) => !k.endsWith('.tmp'));
  }

  /** Re-make "강의 (필기).pdf" shortly after the PDF or handwriting changed. */
  scheduleFlat(id: string) {
    clearTimeout(this.flatTimers.get(id));
    this.flatTimers.set(
      id,
      setTimeout(() => {
        this.flatTimers.delete(id);
        this.run(() => this.makeFlat(id)).catch((e) => log('필기 PDF를 못 만들었어요', e));
      }, 1500),
    );
  }

  async makeFlat(id: string) {
    const item = this.item(id);
    const fe = this.st.files[id];
    if (!item || !fe || fe.gone || !fe.ink) return;
    const pdf = this.abs(fe.pdf);
    const ink = this.abs(fe.ink);
    if (!existsSync(pdf) || !existsSync(ink)) return;
    const doc = JSON.parse(await fs.readFile(ink, 'utf8')) as InkDoc;
    const flat = this.sidecars(fe.pdf).flat;
    if (!hasInk(doc)) {
      if (fe.flat && existsSync(this.abs(fe.flat))) await fs.rm(this.abs(fe.flat));
      delete fe.flat;
      return this.save();
    }
    const t0 = Date.now();
    const bytes = await flatten(new Uint8Array(await fs.readFile(pdf)), doc, async (key) => {
      const p = this.imgPath(key);
      return p && existsSync(p) ? new Uint8Array(await fs.readFile(p)) : null;
    });
    await fs.writeFile(this.abs(flat), bytes);
    fe.flat = flat;
    log('필기 PDF 만듦', flat, `${Date.now() - t0}ms`);
    await this.save();
  }

  // ---------- moving everything to another root folder ----------
  async moveRoot(newRoot: string) {
    const oldRoot = this.root;
    if (path.resolve(newRoot) === path.resolve(oldRoot)) return;
    await fs.mkdir(newRoot, { recursive: true });
    for (const fe of Object.values(this.st.files)) {
      for (const rel of [fe.pdf, fe.ink, fe.flat]) {
        if (!rel) continue;
        const from = path.join(oldRoot, ...rel.split('/'));
        const to = path.join(newRoot, ...rel.split('/'));
        if (!existsSync(from) || existsSync(to)) continue;
        await fs.mkdir(path.dirname(to), { recursive: true });
        await fs.rename(from, to).catch(async () => {
          await fs.copyFile(from, to);
          await fs.rm(from);
        });
      }
    }
    this.root = newRoot;
    await this.save();
  }
}

/** A name that works as a Windows file/folder name. */
export function safe(name: string): string {
  const s = name
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_')
    .trim()
    .replace(/[. ]+$/, '');
  return s || '이름 없음';
}
