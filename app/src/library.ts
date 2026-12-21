// The library (서재): 학기 > 과목 > PDF. Everything lives on this device (IndexedDB):
//   library      → { semesters, courses, items }
//   pdf:<id>     → the PDF file
//   thumb:<id>   → first-page thumbnail with ink (JPEG)
//   ink:<fp>     → handwriting, keyed by the PDF's fingerprint (see doc.ts)
import { Doc, renderRegion } from './doc';
import { newId } from './ink';
import { VIEWER } from './mode';
import { kvDel, kvGet, kvSet } from './store';
import { studyCard, studyReady } from './study';
import { askText, confirmBox, openMenu, type MenuItem } from './ui';
import { byWeek, defaultStart, weekName, weekNo } from './weeks';

// `u` = when the record last changed (for sync: the newer change wins).
export interface Semester {
  id: string;
  name: string;
  start?: string; // 개강일 YYYY-MM-DD, for week numbers
  u?: number;
}
export interface Course {
  id: string;
  semesterId: string;
  name: string;
  study?: string; // study-os course id: the course's study app (set by the laptop)
  u?: number;
}
export interface Item {
  id: string;
  name: string;
  courseId: string | null; // null = 미분류
  fp: string; // pdf fingerprint
  pages: number;
  added: number;
  opened: number;
  thumbAt: number;
  week?: string; // "3주차": the week folder on the laptop
  u?: number;
}
export interface Library {
  v: 1;
  semesters: Semester[];
  courses: Course[];
  items: Item[];
  deleted?: Record<string, number>; // id → when it was deleted (so sync doesn't bring it back)
}

export const lib: Library = { v: 1, semesters: [], courses: [], items: [] };

/** Mark a record changed now. */
export const touch = <T extends { u?: number }>(r: T) => ((r.u = Date.now()), r);
function forget(...ids: string[]) {
  lib.deleted ??= {};
  for (const id of ids) lib.deleted[id] = Date.now();
}

/** Remove a document's files from this device (its handwriting only if no other entry uses the same PDF). */
export async function dropItemData(item: Item) {
  await Promise.all([kvDel('pdf:' + item.id), kvDel('thumb:' + item.id)]);
  if (!lib.items.some((i) => i.fp === item.fp && i.id !== item.id)) await kvDel('ink:' + item.fp);
}

export async function loadLibrary(): Promise<boolean> {
  const saved = await kvGet<Library>('library');
  if (saved) Object.assign(lib, saved);
  return !!saved;
}
export const saveLibrary = () => kvSet('library', lib);

export async function itemPdf(id: string): Promise<ArrayBuffer | null> {
  const b = await kvGet<Blob>('pdf:' + id);
  return b ? b.arrayBuffer() : null;
}

export const itemById = (id: string) => lib.items.find((i) => i.id === id);
export const courseById = (id: string | null) => lib.courses.find((c) => c.id === id);
export const semesterById = (id: string) => lib.semesters.find((s) => s.id === id);

export function itemPath(item: Item): string {
  const c = courseById(item.courseId);
  if (!c) return '미분류';
  return `${semesterById(c.semesterId)?.name ?? ''} › ${c.name} › ${itemWeek(item)}`;
}

/** The week a lecture belongs to: chosen, else from the day it was added (same rule as the laptop). */
export function itemWeek(item: Item): string {
  if (item.week) return item.week;
  const c = courseById(item.courseId);
  return weekName(weekNo(item.added, c ? semesterById(c.semesterId)?.start : undefined));
}

/** Week for something added to a course now. */
function weekNow(courseId: string | null): string | undefined {
  const c = courseById(courseId);
  return c ? weekName(weekNo(Date.now(), semesterById(c.semesterId)?.start)) : undefined;
}

/** "2026-2학기" style name for the semester a date falls in (Korean calendar). */
export function semesterName(d = new Date()): string {
  const y = d.getFullYear();
  const m = d.getMonth() + 1;
  if (m <= 1) return `${y - 1}-2학기`;
  if (m <= 7) return `${y}-1학기`;
  return `${y}-2학기`;
}

export function addSemester(name: string): Semester {
  const s: Semester = { id: newId(), name, u: Date.now() };
  lib.semesters.push(s);
  return s;
}

/** Put a PDF in the library. The same PDF twice is not duplicated: the existing one is returned. */
export async function importPdf(data: ArrayBuffer, name: string, courseId: string | null): Promise<{ item: Item; dup: boolean }> {
  const id = newId();
  const doc = await Doc.open(id, name, data);
  try {
    const fp = doc.pdf.fingerprints[0] ?? id;
    const existing = lib.items.find((i) => i.fp === fp);
    if (existing) return { item: existing, dup: true };
    const item: Item = {
      id, name, courseId, fp, pages: doc.pages.length, added: Date.now(), opened: 0, thumbAt: 0, week: weekNow(courseId), u: Date.now(),
    };
    await kvSet('pdf:' + item.id, new Blob([data], { type: 'application/pdf' }));
    try {
      await kvSet('thumb:' + id, await renderRegion(doc, 0, [0, 0, 1, 1], 420, 'image/jpeg', 0.85));
      item.thumbAt = Date.now();
    } catch {
      /* thumbnail is made later, when the PDF is first opened */
    }
    lib.items.push(item);
    await saveLibrary();
    return { item, dup: false };
  } finally {
    await doc.close();
  }
}

/** First-page thumbnail (with handwriting) made from what is stored on this device. */
export async function rebuildThumb(item: Item) {
  const data = await itemPdf(item.id);
  if (!data) return;
  const doc = await Doc.open(item.id, item.name, data);
  try {
    await setThumb(item, await renderRegion(doc, 0, [0, 0, 1, 1], 420, 'image/jpeg', 0.85));
  } finally {
    await doc.close();
  }
}

// ---------- thumbnails ----------
const thumbUrls = new Map<string, { at: number; url: Promise<string | null> }>();

export async function setThumb(item: Item, blob: Blob) {
  await kvSet('thumb:' + item.id, blob);
  item.thumbAt = Date.now();
  await saveLibrary();
}

function thumbUrl(item: Item): Promise<string | null> {
  const c = thumbUrls.get(item.id);
  if (c && c.at === item.thumbAt) return c.url;
  c?.url.then((u) => u && URL.revokeObjectURL(u));
  const url = kvGet<Blob>('thumb:' + item.id).then((b) => (b ? URL.createObjectURL(b) : null));
  thumbUrls.set(item.id, { at: item.thumbAt, url });
  return url;
}

// ---------- screen ----------
type Sel = { kind: 'recent' } | { kind: 'unfiled' } | { kind: 'course'; id: string };
let sel: Sel = JSON.parse(localStorage.getItem('dn-lib-sel') || '{"kind":"recent"}');
// The two halves of the library: lecture PDFs and notes (서재), and the study-os apps (학습앱).
let tab: 'lib' | 'apps' = localStorage.getItem('dn-lib-tab') === 'apps' ? 'apps' : 'lib';
const setSel = (s: Sel) => {
  sel = s;
  localStorage.setItem('dn-lib-sel', JSON.stringify(s));
  render();
  if (!drawer.hidden) renderDrawer();
};

export interface LibraryOptions {
  mode: 'browse' | 'pick';
  onOpen: (item: Item) => void;
  onImport: (files: File[], courseId: string | null) => void;
  onCancel?: () => void;
  onStudy?: (studyId: string) => void;
  onNewNote?: (courseId: string | null) => void;
}
let opts: LibraryOptions | null = null;

const root = document.createElement('section');
root.className = 'library';
root.hidden = true;
root.innerHTML = `
  <aside class="lib-side">
    <div class="lib-brand">Dumbo Notes</div>
    <div class="lib-tabs" role="tablist" hidden>
      <button role="tab" data-tab="lib">서재</button>
      <button role="tab" data-tab="apps">학습앱</button>
    </div>
    <nav class="lib-nav"></nav>
    <div class="lib-foot">
      <button class="lib-link" title="노트북 연결"></button>
      <button class="tb-btn text lib-sync" title="노트북과 동기화"><span class="sync-ico"></span><span class="sync-label">동기화</span></button>
    </div>
    <div class="lib-ver"><span class="ver-label"></span><button class="ver-btn">업데이트</button></div>
  </aside>
  <div class="lib-main">
    <header class="lib-head">
      <button class="tb-btn text lib-cancel">취소</button>
      <div class="lib-titles"><h1 class="lib-title"></h1><div class="lib-sub"></div></div>
      <button class="tb-btn icon lib-more" title="과목 관리">⋯</button>
      <button class="tb-btn text lib-study" title="이 과목의 study-os 학습앱" hidden>학습앱</button>
      <button class="tb-btn text lib-note" title="빈 노트 만들기">새 노트</button>
      <button class="tb-btn text lib-import">PDF 가져오기</button>
    </header>
    <div class="lib-grid"></div>
  </div>`;
const q = <T extends HTMLElement>(s: string) => root.querySelector(s) as T;
const nav = q<HTMLElement>('.lib-nav');
const grid = q<HTMLDivElement>('.lib-grid');
const fileInput = document.createElement('input');
fileInput.type = 'file';
fileInput.accept = 'application/pdf,.pdf';
fileInput.multiple = true;
fileInput.hidden = true;
root.append(fileInput);

// One file picker for the library screen and the drawer; whoever opened it gets the files.
let importTo: ((files: File[], courseId: string | null) => void) | undefined;
function pickFiles(to: (files: File[], courseId: string | null) => void) {
  importTo = to;
  fileInput.click();
}
q<HTMLButtonElement>('.lib-import').onclick = () => pickFiles((f, c) => opts?.onImport(f, c));
q<HTMLButtonElement>('.lib-note').onclick = () => opts?.onNewNote?.(currentCourseId());
fileInput.onchange = () => {
  const files = Array.from(fileInput.files ?? []);
  fileInput.value = '';
  if (files.length) importTo?.(files, currentCourseId());
};
q<HTMLButtonElement>('.lib-cancel').onclick = () => opts?.onCancel?.();
for (const b of root.querySelectorAll<HTMLButtonElement>('.lib-tabs button'))
  b.onclick = () => {
    tab = b.dataset.tab === 'apps' ? 'apps' : 'lib';
    localStorage.setItem('dn-lib-tab', tab);
    grid.scrollTop = 0;
    render();
  };

// ---------- sync button (the work is in sync.ts) ----------
export const syncHooks = { sync: () => {}, settings: () => {} };
/** 「학습자료 만들기」 on a week row (main.ts fills these in). */
export const makeHooks = {
  label: (_courseId: string, _week: string): string | null => null, // null: no button for this course
  busy: (_courseId: string, _week: string) => false,
  open: (_courseId: string, _week: string) => {},
};
q<HTMLButtonElement>('.lib-sync').onclick = () => syncHooks.sync();

// ---------- app version and 「업데이트」 (main.ts does the work) ----------
export const updateHooks = { check: async () => {} };
q<HTMLSpanElement>('.ver-label').textContent = `버전 ${__BUILD__}`;
const verBtn = q<HTMLButtonElement>('.ver-btn');
verBtn.onclick = async () => {
  verBtn.disabled = true;
  verBtn.textContent = '확인 중…';
  try {
    await updateHooks.check();
  } finally {
    verBtn.disabled = false;
    setUpdateReady(verBtn.classList.contains('ready'));
  }
};
/** A new version is downloaded and waiting: the button says so. */
export function setUpdateReady(ready: boolean) {
  verBtn.classList.toggle('ready', ready);
  verBtn.textContent = ready ? '새 버전 적용' : '업데이트';
}
q<HTMLButtonElement>('.lib-link').onclick = () => syncHooks.settings();
export function setSyncStatus(busy: boolean, link: string) {
  root.classList.toggle('syncing', busy);
  q<HTMLSpanElement>('.sync-label').textContent = busy ? '동기화 중…' : '동기화';
  q<HTMLButtonElement>('.lib-sync').disabled = busy;
  q<HTMLButtonElement>('.lib-link').textContent = link;
}

export function mountLibrary(parent: HTMLElement) {
  parent.append(root, drawer);
}

export function showLibrary(o: LibraryOptions) {
  opts = o;
  root.hidden = false;
  root.classList.toggle('pick', o.mode === 'pick');
  render();
}
export function hideLibrary() {
  root.hidden = true;
  opts = null;
}
export const libraryVisible = () => !root.hidden;
export function refreshLibrary() {
  if (!root.hidden) render();
  if (!drawer.hidden) renderDrawer();
}

/** Where a newly imported PDF goes: the course being looked at, else 미분류. */
export function currentCourseId(): string | null {
  return sel.kind === 'course' && courseById(sel.id) ? sel.id : null;
}

const byName = (a: { name: string }, b: { name: string }) => a.name.localeCompare(b.name, 'ko', { numeric: true });

function navButton(label: string, count: number | null, on: boolean, onClick: () => void, cls = '') {
  const b = document.createElement('button');
  b.className = `nav-item ${cls}` + (on ? ' on' : '');
  b.innerHTML = `<span class="nav-label"></span>${count === null ? '' : `<span class="nav-count">${count}</span>`}`;
  b.querySelector('.nav-label')!.textContent = label;
  b.onclick = onClick;
  return b;
}

function render() {
  if (sel.kind === 'course' && !courseById(sel.id)) sel = { kind: 'recent' };
  // Tabs only once there is a study app, and never while picking a document.
  const hasApps = lib.courses.some((c) => c.study);
  const apps = hasApps && tab === 'apps' && opts?.mode !== 'pick';
  q<HTMLDivElement>('.lib-tabs').hidden = !hasApps || opts?.mode === 'pick';
  for (const b of root.querySelectorAll<HTMLButtonElement>('.lib-tabs button')) {
    const on = b.dataset.tab === (apps ? 'apps' : 'lib');
    b.classList.toggle('on', on);
    b.setAttribute('aria-selected', String(on));
  }
  root.classList.toggle('apps', apps);
  if (apps) return renderApps();
  // sidebar
  nav.replaceChildren();
  nav.append(
    navButton('최근', null, sel.kind === 'recent', () => setSel({ kind: 'recent' }), 'top'),
    navButton('미분류', lib.items.filter((i) => !courseById(i.courseId)).length, sel.kind === 'unfiled', () => setSel({ kind: 'unfiled' }), 'top'),
  );
  const sems = lib.semesters.slice().sort((a, b) => b.name.localeCompare(a.name, 'ko', { numeric: true }));
  for (const s of sems) {
    const head = document.createElement('div');
    head.className = 'nav-sem';
    const name = document.createElement('span');
    name.textContent = s.name;
    const more = document.createElement('button');
    more.className = 'nav-more';
    more.textContent = '⋯';
    more.title = '학기 관리';
    more.onclick = () => semesterMenu(more, s);
    head.append(name, more);
    nav.append(head);
    for (const c of lib.courses.filter((c) => c.semesterId === s.id).sort(byName)) {
      nav.append(
        navButton(c.name, lib.items.filter((i) => i.courseId === c.id).length, sel.kind === 'course' && sel.id === c.id, () =>
          setSel({ kind: 'course', id: c.id }),
        ),
      );
    }
    const add = document.createElement('button');
    add.className = 'nav-add';
    add.textContent = '+ 과목 추가';
    add.onclick = () => addCourse(s);
    nav.append(add);
  }
  const addSem = document.createElement('button');
  addSem.className = 'nav-add sem';
  addSem.textContent = '+ 학기 추가';
  addSem.onclick = async () => {
    const name = await askText('새 학기 이름', semesterName(), '추가');
    if (!name) return;
    addSemester(name);
    await saveLibrary();
    render();
  };
  nav.append(addSem);

  // header
  const title = q<HTMLHeadingElement>('.lib-title');
  const sub = q<HTMLDivElement>('.lib-sub');
  const moreBtn = q<HTMLButtonElement>('.lib-more');
  const studyBtn = q<HTMLButtonElement>('.lib-study');
  studyBtn.hidden = true;
  let items: Item[];
  if (sel.kind === 'course') {
    const c = courseById(sel.id)!;
    title.textContent = c.name;
    sub.textContent = semesterById(c.semesterId)?.name ?? '';
    items = lib.items.filter((i) => i.courseId === c.id).sort(byName);
    moreBtn.hidden = opts?.mode === 'pick';
    moreBtn.onclick = () => courseMenu(moreBtn, c);
    studyBtn.hidden = !c.study || opts?.mode === 'pick' || !opts?.onStudy;
    studyBtn.onclick = () => c.study && opts?.onStudy?.(c.study);
  } else if (sel.kind === 'unfiled') {
    title.textContent = '미분류';
    sub.textContent = '과목에 넣지 않은 자료';
    items = lib.items.filter((i) => !courseById(i.courseId)).sort(byName);
    moreBtn.hidden = true;
  } else {
    title.textContent = '최근';
    sub.textContent = '최근에 열거나 넣은 자료';
    items = lib.items.slice().sort((a, b) => (b.opened || b.added) - (a.opened || a.added)).slice(0, 40);
    moreBtn.hidden = true;
  }
  if (opts?.mode === 'pick') sub.textContent = '나란히 볼 문서를 고르세요 · ' + sub.textContent;

  // grid
  grid.replaceChildren();
  if (!items.length) {
    const e = document.createElement('div');
    e.className = 'lib-empty';
    e.textContent =
      sel.kind === 'course'
        ? courseById(sel.id)?.study
          ? '강의 PDF는 아직 없어요. 위의 「학습앱」으로 이 과목 학습앱을 열 수 있어요.'
          : '아직 자료가 없어요. 「PDF 가져오기」로 강의 PDF를 넣어 보세요.'
        : '아직 자료가 없어요.';
    grid.append(e);
    return;
  }
  if (sel.kind === 'course') {
    // Grouped by week, like the week folders on the laptop.
    const weeks = [...new Set(items.map(itemWeek))].sort(byWeek);
    for (const w of weeks) {
      const h = document.createElement('div');
      h.className = 'lib-week';
      const name = document.createElement('span');
      name.textContent = w;
      h.append(name);
      const label = opts?.mode === 'browse' ? makeHooks.label(sel.id, w) : null;
      if (label) {
        const b = document.createElement('button');
        b.className = 'lib-make' + (makeHooks.busy(sel.id, w) ? ' busy' : '');
        b.textContent = label;
        const courseId = sel.id;
        b.onclick = () => makeHooks.open(courseId, w);
        h.append(b);
      }
      grid.append(h);
      for (const item of items.filter((i) => itemWeek(i) === w)) grid.append(card(item, false));
    }
    return;
  }
  for (const item of items) grid.append(card(item, sel.kind === 'recent'));
}

let appsRender = 0;
/** The 학습앱 tab: every course's study app as a card, grouped by semester like the 서재 side. */
function renderApps() {
  const run = ++appsRender;
  nav.replaceChildren();
  q<HTMLButtonElement>('.lib-study').hidden = true;
  q<HTMLButtonElement>('.lib-more').hidden = true;
  const courses = lib.courses.filter((c) => c.study);
  q<HTMLHeadingElement>('.lib-title').textContent = '학습앱';
  q<HTMLDivElement>('.lib-sub').textContent = `${courses.length}개 · 과목마다 노트북에서 만든 study-os 학습앱`;
  grid.replaceChildren();
  const sems = lib.semesters.slice().sort((a, b) => b.name.localeCompare(a.name, 'ko', { numeric: true }));
  for (const s of sems) {
    const here = courses.filter((c) => c.semesterId === s.id).sort(byName);
    if (!here.length) continue;
    const h = document.createElement('div');
    h.className = 'lib-week';
    h.append(Object.assign(document.createElement('span'), { textContent: s.name }));
    grid.append(h);
    for (const c of here) grid.append(appCard(c, run));
  }
}

function appCard(c: Course, run: number) {
  const id = c.study!;
  const el = document.createElement('button');
  el.className = 'app-card';
  el.innerHTML = `
    <div class="app-top"><span class="app-badge"></span><span class="app-term"></span></div>
    <div class="app-title"></div>
    <div class="app-course"></div>
    <div class="app-bar"><i></i></div>
    <div class="app-meta"></div>`;
  const $ = <T extends HTMLElement>(s: string) => el.querySelector(s) as T;
  $('.app-title').textContent = c.name;
  $('.app-course').textContent = c.name;
  $('.app-badge').textContent = c.name.slice(0, 4);
  el.onclick = () => opts?.onStudy?.(id);
  (async () => {
    const [ready, info] = await Promise.all([studyReady(id), studyCard(id)]);
    if (run !== appsRender) return;
    if (info) {
      if (info.color) el.style.setProperty('--app', info.color);
      $('.app-title').textContent = info.title;
      if (info.short) $('.app-badge').textContent = info.short;
      $('.app-term').textContent = info.term;
      $('.app-course').hidden = info.title === c.name;
      const pct = info.sections ? Math.round((info.read / info.sections) * 100) : 0;
      $<HTMLElement>('.app-bar i').style.width = `${pct}%`;
      const parts = [`${pct}% 읽음`];
      if (info.exam) parts.push(`${info.exam.days === 0 ? 'D-DAY' : 'D-' + info.exam.days} ${info.exam.label}`);
      $('.app-meta').textContent = parts.join(' · ');
    }
    if (!ready) {
      el.classList.add('missing');
      $('.app-meta').textContent = '아직 이 기기에 없어요 · 집에서 동기화하면 받아요';
    }
  })();
  return el;
}

function card(item: Item, showPath: boolean) {
  const el = document.createElement('div');
  el.className = 'card';
  const open = document.createElement('button');
  open.className = 'card-open';
  const thumb = document.createElement('div');
  thumb.className = 'thumb';
  thumbUrl(item).then((u) => {
    if (!u) return;
    const img = document.createElement('img');
    img.src = u;
    img.alt = '';
    thumb.append(img);
  });
  const name = document.createElement('div');
  name.className = 'card-name';
  name.textContent = item.name;
  const meta = document.createElement('div');
  meta.className = 'card-meta';
  const d = new Date(item.opened || item.added);
  meta.textContent = `${item.pages}쪽 · ${d.getMonth() + 1}/${d.getDate()}` + (showPath ? ` · ${itemPath(item)}` : '');
  open.append(thumb, name, meta);
  open.onclick = () => opts?.onOpen(item);
  el.append(open);
  if (opts?.mode === 'browse') {
    const more = document.createElement('button');
    more.className = 'card-more';
    more.textContent = '⋯';
    more.title = '이름 바꾸기 · 옮기기 · 삭제';
    more.onclick = () => itemMenu(more, item);
    el.append(more);
  }
  return el;
}

function itemMenu(anchor: Element, item: Item) {
  openMenu(anchor, [
    {
      label: '이름 바꾸기',
      fn: async () => {
        const name = await askText('이름 바꾸기', item.name, '바꾸기');
        if (!name) return;
        item.name = name;
        touch(item);
        await saveLibrary();
        render();
      },
    },
    { label: '다른 과목으로 옮기기', fn: () => moveMenu(anchor, item) },
    ...(courseById(item.courseId) ? [{ label: `주차 바꾸기 (지금 ${itemWeek(item)})`, fn: () => weekMenu(anchor, item) }] : []),
    {
      label: '삭제',
      danger: true,
      fn: async () => {
        const ok = await confirmBox(
          `‘${item.name}’ 삭제`,
          'PDF와 필기가 이 기기에서 지워지고 되돌릴 수 없어요. 노트북에 동기화된 파일은 노트북에 그대로 남아요.',
          '삭제',
          true,
        );
        if (!ok) return;
        lib.items = lib.items.filter((i) => i !== item);
        forget(item.id);
        await saveLibrary();
        await dropItemData(item);
        render();
      },
    },
  ]);
}

function weekMenu(anchor: Element, item: Item) {
  const used = lib.items.filter((i) => i.courseId === item.courseId).map(itemWeek);
  const weeks = [...new Set([...used, ...Array.from({ length: 16 }, (_, i) => weekName(i + 1))])].sort(byWeek);
  const set = async (w: string) => {
    item.week = w;
    touch(item);
    await saveLibrary();
    refreshLibrary();
  };
  openMenu(
    anchor,
    [
      ...weeks.filter((w) => w !== itemWeek(item)).map((w) => ({ label: w, fn: () => set(w) })),
      {
        label: '직접 입력…',
        fn: async () => {
          const w = await askText('주차 (폴더 이름)', itemWeek(item), '바꾸기', { placeholder: '예: 3주차, 중간고사 정리' });
          if (w) set(w);
        },
      },
    ],
    `‘${item.name}’ 주차`,
  );
}

function moveMenu(anchor: Element, item: Item) {
  const targets: MenuItem[] = [];
  if (item.courseId) targets.push({ label: '미분류', fn: () => moveTo(item, null) });
  for (const s of lib.semesters.slice().sort((a, b) => b.name.localeCompare(a.name, 'ko', { numeric: true }))) {
    for (const c of lib.courses.filter((c) => c.semesterId === s.id).sort(byName)) {
      if (c.id !== item.courseId) targets.push({ label: `${s.name} › ${c.name}`, fn: () => moveTo(item, c.id) });
    }
  }
  if (!targets.length) targets.push({ label: '먼저 과목을 추가하세요', fn: () => {} });
  openMenu(anchor, targets, '어디로 옮길까요?');
}

async function moveTo(item: Item, courseId: string | null) {
  item.courseId = courseId;
  if (!item.week) item.week = weekNow(courseId);
  touch(item);
  await saveLibrary();
  refreshLibrary();
}

async function addCourse(s: Semester) {
  const name = await askText(`${s.name}에 과목 추가`, '', '추가');
  if (!name) return;
  const c: Course = { id: newId(), semesterId: s.id, name, u: Date.now() };
  lib.courses.push(c);
  await saveLibrary();
  setSel({ kind: 'course', id: c.id });
}

function semesterMenu(anchor: Element, s: Semester) {
  openMenu(anchor, [
    { label: '과목 추가', fn: () => addCourse(s) },
    {
      label: `개강일 ${s.start ?? '(자동: ' + defaultStart(Date.now()) + ')'}`,
      fn: async () => {
        const v = await askText('개강일 (주차 계산 기준)', s.start ?? defaultStart(Date.now()), '저장', { placeholder: 'YYYY-MM-DD' });
        if (!v) return;
        if (!/^\d{4}-\d{2}-\d{2}$/.test(v)) return void confirmBox('날짜 형식', '2027-03-02 처럼 써 주세요.', '확인');
        s.start = v;
        touch(s);
        await saveLibrary();
        render();
      },
    },
    {
      label: '학기 이름 바꾸기',
      fn: async () => {
        const name = await askText('학기 이름', s.name, '바꾸기');
        if (!name) return;
        s.name = name;
        touch(s);
        await saveLibrary();
        render();
      },
    },
    {
      label: '학기 삭제',
      danger: true,
      fn: async () => {
        const courses = lib.courses.filter((c) => c.semesterId === s.id);
        const ok = await confirmBox(
          `‘${s.name}’ 삭제`,
          courses.length ? `과목 ${courses.length}개도 함께 지워져요. 안에 있던 자료는 미분류로 옮겨져요.` : '빈 학기를 지워요.',
          '삭제',
          true,
        );
        if (!ok) return;
        const ids = new Set(courses.map((c) => c.id));
        for (const i of lib.items) if (i.courseId && ids.has(i.courseId)) touch(Object.assign(i, { courseId: null }));
        forget(s.id, ...ids);
        lib.courses = lib.courses.filter((c) => !ids.has(c.id));
        lib.semesters = lib.semesters.filter((x) => x !== s);
        await saveLibrary();
        render();
      },
    },
  ]);
}

function courseMenu(anchor: Element, c: Course) {
  const moves: MenuItem[] = lib.semesters
    .filter((s) => s.id !== c.semesterId)
    .map((s) => ({
      label: `${s.name}(으)로 옮기기`,
      fn: async () => {
        c.semesterId = s.id;
        touch(c);
        await saveLibrary();
        render();
      },
    }));
  openMenu(anchor, [
    {
      label: '과목 이름 바꾸기',
      fn: async () => {
        const name = await askText('과목 이름', c.name, '바꾸기');
        if (!name) return;
        c.name = name;
        touch(c);
        await saveLibrary();
        render();
      },
    },
    ...moves,
    {
      label: '과목 삭제',
      danger: true,
      fn: async () => {
        const n = lib.items.filter((i) => i.courseId === c.id).length;
        const ok = await confirmBox(`‘${c.name}’ 삭제`, n ? `안에 있던 자료 ${n}개는 미분류로 옮겨져요.` : '빈 과목을 지워요.', '삭제', true);
        if (!ok) return;
        for (const i of lib.items) if (i.courseId === c.id) touch(Object.assign(i, { courseId: null }));
        lib.courses = lib.courses.filter((x) => x !== c);
        forget(c.id);
        await saveLibrary();
        setSel({ kind: 'recent' });
      },
    },
  ]);
}

// ---------- drawer: the library over an open document ----------
export interface DrawerOptions {
  openIds: () => string[]; // documents on screen now
  split: () => boolean;
  onOpen: (item: Item) => void; // replace the pane being written in
  onBeside: (item: Item) => void; // open in the other pane
  onImport: (files: File[], courseId: string | null) => void;
  onFull: () => void; // go to the whole library screen
  onChanged: () => void; // a name changed
  // Long-press a document and drag it onto the left/right half of the screen.
  onDragStart: () => void;
  onDragMove: (x: number, y: number) => void;
  onDrop: (item: Item, x: number, y: number) => boolean; // false: not over a side
  onDragCancel: () => void;
}
let dOpts: DrawerOptions | null = null;
let dLevel: 'nav' | 'items' = 'items';

const drawer = document.createElement('div');
drawer.className = 'drawer';
drawer.hidden = true;
drawer.innerHTML = `
  <div class="drawer-backdrop"></div>
  <aside class="drawer-panel">
    <header class="drawer-head">
      <button class="drawer-back" title="과목 목록">‹</button>
      <div class="drawer-titles"><div class="drawer-title"></div><div class="drawer-sub"></div></div>
      <button class="drawer-import" title="이 과목에 PDF 가져오기">+ 가져오기</button>
    </header>
    <div class="drawer-body"></div>
    <footer class="drawer-foot"><button class="drawer-full">서재 전체 화면으로</button></footer>
  </aside>`;
const dq = <T extends HTMLElement>(s: string) => drawer.querySelector(s) as T;
const dBody = dq<HTMLDivElement>('.drawer-body');
dq<HTMLDivElement>('.drawer-backdrop').onclick = () => closeDrawer();
dq<HTMLButtonElement>('.drawer-back').onclick = () => {
  dLevel = dLevel === 'nav' ? 'items' : 'nav';
  renderDrawer();
};
dq<HTMLButtonElement>('.drawer-import').onclick = () => pickFiles((f, c) => dOpts?.onImport(f, c));
dq<HTMLButtonElement>('.drawer-full').onclick = () => dOpts?.onFull();

/** Open the drawer showing the course of `current` (the document being written in). */
export function openDrawer(o: DrawerOptions, current?: Item) {
  dOpts = o;
  if (current) {
    sel = courseById(current.courseId) ? { kind: 'course', id: current.courseId! } : { kind: 'unfiled' };
    localStorage.setItem('dn-lib-sel', JSON.stringify(sel));
  }
  dLevel = 'items';
  drawer.hidden = false;
  renderDrawer();
}
export function closeDrawer() {
  drawer.hidden = true;
  dOpts = null;
}
export const drawerOpen = () => !drawer.hidden;

function selInfo(): { title: string; sub: string; items: Item[] } {
  if (sel.kind === 'course' && courseById(sel.id)) {
    const c = courseById(sel.id)!;
    return { title: c.name, sub: semesterById(c.semesterId)?.name ?? '', items: lib.items.filter((i) => i.courseId === c.id).sort(byName) };
  }
  if (sel.kind === 'unfiled') return { title: '미분류', sub: '과목에 넣지 않은 자료', items: lib.items.filter((i) => !courseById(i.courseId)).sort(byName) };
  return {
    title: '최근',
    sub: '최근에 열거나 넣은 자료',
    items: lib.items.slice().sort((a, b) => (b.opened || b.added) - (a.opened || a.added)).slice(0, 40),
  };
}

function renderDrawer() {
  if (!dOpts) return;
  const title = dq<HTMLDivElement>('.drawer-title');
  const sub = dq<HTMLDivElement>('.drawer-sub');
  const back = dq<HTMLButtonElement>('.drawer-back');
  dBody.replaceChildren();
  if (dLevel === 'nav') {
    title.textContent = '서재';
    sub.textContent = '과목을 고르세요';
    back.textContent = '›';
    back.title = '자료 목록';
    const go = (s: Sel) => {
      dLevel = 'items';
      setSel(s);
    };
    dBody.append(
      navButton('최근', null, sel.kind === 'recent', () => go({ kind: 'recent' }), 'top'),
      navButton('미분류', lib.items.filter((i) => !courseById(i.courseId)).length, sel.kind === 'unfiled', () => go({ kind: 'unfiled' }), 'top'),
    );
    for (const s of lib.semesters.slice().sort((a, b) => b.name.localeCompare(a.name, 'ko', { numeric: true }))) {
      const head = document.createElement('div');
      head.className = 'nav-sem';
      head.textContent = s.name;
      dBody.append(head);
      for (const c of lib.courses.filter((c) => c.semesterId === s.id).sort(byName)) {
        dBody.append(
          navButton(c.name, lib.items.filter((i) => i.courseId === c.id).length, sel.kind === 'course' && sel.id === c.id, () =>
            go({ kind: 'course', id: c.id }),
          ),
        );
      }
    }
    return;
  }
  const info = selInfo();
  title.textContent = info.title;
  sub.textContent = info.sub;
  back.textContent = '‹';
  back.title = '과목 목록';
  if (!info.items.length) {
    const e = document.createElement('div');
    e.className = 'lib-empty';
    e.textContent = '아직 자료가 없어요.';
    dBody.append(e);
    return;
  }
  const open = new Set(dOpts.openIds());
  for (const item of info.items) dBody.append(drawerRow(item, open.has(item.id), sel.kind === 'recent'));
}

function drawerRow(item: Item, isOpen: boolean, showPath: boolean) {
  const row = document.createElement('div');
  row.className = 'drow' + (isOpen ? ' open' : '');
  const btn = document.createElement('button');
  btn.className = 'drow-open';
  const thumb = document.createElement('div');
  thumb.className = 'drow-thumb';
  thumbUrl(item).then((u) => {
    if (!u) return;
    const img = document.createElement('img');
    img.src = u;
    img.alt = '';
    thumb.append(img);
  });
  const text = document.createElement('div');
  text.className = 'drow-text';
  const name = document.createElement('div');
  name.className = 'drow-name';
  name.textContent = item.name;
  const meta = document.createElement('div');
  meta.className = 'drow-meta';
  meta.textContent =
    (isOpen ? '열려 있음 · ' : '') + `${item.pages}쪽` + (showPath ? ` · ${itemPath(item)}` : courseById(item.courseId) ? ` · ${itemWeek(item)}` : '');
  text.append(name, meta);
  btn.append(thumb, text);
  btn.onclick = () => {
    if (suppressClick) return;
    dOpts?.onOpen(item);
  };
  btn.addEventListener('pointerdown', (e) => startPress(e, item, btn));
  const more = document.createElement('button');
  more.className = 'drow-more';
  more.textContent = '⋯';
  more.onclick = () => {
    const o = dOpts;
    if (!o) return;
    const beside = { label: o.split() ? '반대쪽에 열기' : '나란히 열기', fn: () => o.onBeside(item) };
    if (VIEWER) return openMenu(more, [beside]);
    openMenu(more, [
      beside,
      {
        label: '이름 바꾸기',
        fn: async () => {
          const n = await askText('이름 바꾸기', item.name, '바꾸기');
          if (!n) return;
          item.name = n;
          touch(item);
          await saveLibrary();
          o.onChanged();
          renderDrawer();
        },
      },
      { label: '다른 과목으로 옮기기', fn: () => moveMenu(more, item) },
    ]);
  };
  row.append(btn, more);
  return row;
}

// ---------- long-press drag out of the drawer ----------
const HOLD_MS = 350;
let suppressClick = false;
let dragging = false;
let ghost: HTMLDivElement | null = null;

// While dragging, stop the drawer list from scrolling under the finger.
drawer.addEventListener(
  'touchmove',
  (e) => {
    if (dragging) e.preventDefault();
  },
  { passive: false },
);

function startPress(e: PointerEvent, item: Item, btn: HTMLElement) {
  if (e.button > 0) return;
  suppressClick = false;
  const x0 = e.clientX;
  const y0 = e.clientY;
  let started = false;
  const timer = window.setTimeout(() => {
    started = true;
    beginDrag(item, btn, x0, y0);
    try {
      btn.setPointerCapture(e.pointerId);
    } catch {
      /* pointer already gone */
    }
  }, HOLD_MS);
  const move = (ev: PointerEvent) => {
    if (ev.pointerId !== e.pointerId) return;
    if (!started) {
      if (Math.hypot(ev.clientX - x0, ev.clientY - y0) > 8) cleanup(); // a scroll, not a hold
      return;
    }
    ev.preventDefault();
    moveGhost(ev.clientX, ev.clientY);
    dOpts?.onDragMove(ev.clientX, ev.clientY);
  };
  const up = (ev: PointerEvent) => {
    if (ev.pointerId !== e.pointerId) return;
    const wasStarted = started;
    cleanup();
    if (!wasStarted) return;
    suppressClick = true; // the click that follows this pointerup must not open the item
    setTimeout(() => (suppressClick = false), 400);
    endDrag();
    const dropped = ev.type === 'pointerup' && dOpts ? dOpts.onDrop(item, ev.clientX, ev.clientY) : false;
    if (!dropped) {
      dOpts?.onDragCancel();
      drawer.classList.remove('dragging');
    }
  };
  const cleanup = () => {
    clearTimeout(timer);
    window.removeEventListener('pointermove', move);
    window.removeEventListener('pointerup', up);
    window.removeEventListener('pointercancel', up);
  };
  window.addEventListener('pointermove', move, { passive: false });
  window.addEventListener('pointerup', up);
  window.addEventListener('pointercancel', up);
}

function beginDrag(item: Item, btn: HTMLElement, x: number, y: number) {
  dragging = true;
  ghost = document.createElement('div');
  ghost.className = 'drag-ghost';
  const thumb = btn.querySelector('.drow-thumb')?.cloneNode(true) as HTMLElement | undefined;
  const name = document.createElement('div');
  name.textContent = item.name;
  if (thumb) ghost.append(thumb);
  ghost.append(name);
  document.body.append(ghost);
  moveGhost(x, y);
  drawer.classList.add('dragging'); // the list slides away so both halves of the screen show
  dOpts?.onDragStart();
  dOpts?.onDragMove(x, y);
}

function moveGhost(x: number, y: number) {
  if (ghost) ghost.style.transform = `translate(${x - 30}px, ${y - 40}px)`;
}

function endDrag() {
  dragging = false;
  ghost?.remove();
  ghost = null;
}
