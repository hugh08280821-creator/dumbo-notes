// 「학습자료 만들기」: the iPad asks, this laptop runs Claude Code on the course folder.
//
// One job = study-os's "이번주 반영해줘" for one week folder (plus any week whose material was taken in but
// never written up), or, for a course without a study app yet, making the app first. Claude runs headless
// in the course folder in auto permission mode, as when the student works there directly, with the
// study-os skill. The student's handwriting goes in as the week's 「(필기).pdf」, which study-os reads
// as notes. Jobs run one at a time; their state and the final report go back to the iPad on sync.
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, statSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { HOME, log } from './config.ts';
import { cleanEnv, findClaude } from './qa.ts';
import type { Store } from './store.ts';

const FILE = path.join(HOME, 'make', 'jobs.json');
const WORK = path.join(HOME, 'make');
const KEEP = 30; // finished jobs remembered
const LIMIT = 2 * 60 * 60_000; // a job that runs longer than this is stopped

export interface Job {
  id: string;
  courseId: string;
  course: string;
  week: string;
  fresh: boolean; // the course had no study app: make it first
  status: 'queued' | 'running' | 'done' | 'failed';
  created: number;
  started?: number;
  finished?: number;
  steps?: number; // tool calls so far
  doing?: string; // what it is doing now (short)
  report?: string; // markdown, from Claude's last message
  error?: string;
}

export class Maker {
  store: Store;
  so: string;
  jobs: Job[] = [];
  private loaded = false;
  private busy = false;
  private child: ReturnType<typeof spawn> | null = null;
  onDone: (j: Job) => void = () => {};

  constructor(store: Store, so: string) {
    this.store = store;
    this.so = so;
  }

  private async load() {
    if (this.loaded) return;
    this.loaded = true;
    try {
      this.jobs = JSON.parse(await fs.readFile(FILE, 'utf8')).jobs ?? [];
    } catch {
      this.jobs = [];
    }
    // The server stopped in the middle: try those again.
    for (const j of this.jobs) if (j.status === 'running') Object.assign(j, { status: 'queued', steps: 0, doing: undefined });
  }
  private async save() {
    await fs.mkdir(path.dirname(FILE), { recursive: true });
    const done = this.jobs.filter((j) => j.status === 'done' || j.status === 'failed');
    const drop = new Set(done.slice(0, Math.max(0, done.length - KEEP)).map((j) => j.id));
    this.jobs = this.jobs.filter((j) => !drop.has(j.id));
    await fs.writeFile(FILE + '.tmp', JSON.stringify({ v: 1, jobs: this.jobs }));
    await fs.rename(FILE + '.tmp', FILE);
  }

  async list(): Promise<Job[]> {
    await this.load();
    return this.jobs;
  }

  /** Where a library course lives on this laptop, if it is a course folder study-os can work in. */
  courseFolder(courseId: string): string | null {
    const c = this.store.course(courseId);
    if (!c || c.id.startsWith('so-')) return null; // an app that lives inside study-os (e.g. last semester)
    const d = this.store.courseAbs(c);
    return d && existsSync(d) ? d : null;
  }

  async request(courseId: string, week: string): Promise<Job> {
    await this.load();
    const dir = this.courseFolder(courseId);
    if (!dir) throw new Error('이 과목은 노트북에 과목 폴더가 없어서 만들 수 없어요');
    if (!/^[^\\/:*?"<>|]{1,60}$/.test(week) || week.startsWith('.')) throw new Error('주차 이름이 이상해요');
    const same = this.jobs.find((j) => j.courseId === courseId && j.week === week && (j.status === 'queued' || j.status === 'running'));
    if (same) return same;
    const j: Job = {
      id: randomUUID(),
      courseId,
      course: this.store.course(courseId)?.name ?? '',
      week,
      fresh: !existsSync(path.join(dir, 'study-app', 'course.yaml')),
      status: 'queued',
      created: Date.now(),
    };
    this.jobs.push(j);
    await this.save();
    this.kick();
    return j;
  }

  kick() {
    if (this.busy) return;
    this.busy = true;
    this.loop()
      .catch((e) => log('학습자료 만들기 오류', e))
      .finally(() => {
        this.busy = false;
      });
  }

  private async loop() {
    await this.load();
    for (let j = this.jobs.find((x) => x.status === 'queued'); j; j = this.jobs.find((x) => x.status === 'queued')) {
      j.status = 'running';
      j.started = Date.now();
      j.steps = 0;
      await this.save();
      try {
        j.report = await this.run(j);
        j.status = 'done';
        log(`학습자료 만듦: ${j.course} ${j.week}`);
      } catch (e) {
        j.status = 'failed';
        j.error = (e as Error).message.slice(0, 500);
        log(`학습자료 만들기 실패: ${j.course} ${j.week}`, j.error);
      }
      j.finished = Date.now();
      j.doing = undefined;
      await this.save();
      this.onDone(j);
    }
  }

  /** Make sure every lecture of that week has its 「(필기).pdf」 with the latest handwriting. */
  private async flats(j: Job) {
    for (const it of this.store.live()) {
      if (it.courseId !== j.courseId) continue;
      const L = this.store.lecture(it.id);
      if (!L || L.week !== j.week || !L.ink || !existsSync(L.ink)) continue;
      if (L.flat && existsSync(L.flat) && statSync(L.flat).mtimeMs >= statSync(L.ink).mtimeMs) continue;
      await this.store.run(() => this.store.makeFlat(it.id)).catch((e) => log('필기 PDF를 못 만들었어요', e));
    }
  }

  private prompt(j: Job, dir: string, shots: string) {
    const so = this.so.replace(/\\/g, '/');
    const first = j.fresh
      ? `이 과목 폴더에는 아직 학습앱(study-app/course.yaml)이 없어요. study-os 스킬의 「처음」대로 학습앱을 먼저 만든 뒤 이어서 반영해 주세요.\n`
      : '';
    return `${first}"${j.week}" 반영해줘.

study-os 스킬(이번주 반영해줘)대로 해 주세요. SO = ${so}
- 과목 폴더: ${dir.replace(/\\/g, '/')}
- 할 일: "${j.week}" 주차 폴더 + ingest가 "아직 단원으로 안 쓴 주차"로 알려 주는 주차 전부.
- 주차 폴더의 「… (필기).pdf」는 학생이 Dumbo Notes(아이패드)에서 강의 슬라이드 위에 쓴 손글씨예요. 필기 자료로 읽어 주세요.
  같은 폴더의 .dumbo/ 는 앱 데이터라 건드리지 않아요. Dumbo에서 만든 빈 노트는 원본 PDF가 줄·모눈 종이뿐이라
  그 노트의 「(필기).pdf」만 보면 돼요.
- 스크린샷 폴더: ${shots.replace(/\\/g, '/')}
- 이 작업은 학생이 아이패드 버튼으로 요청했고 지금 아무도 화면을 보고 있지 않아요. 묻지 말고 끝까지 해 주세요.
  모르는 건 비워 두고 보고에 한 줄로 남겨 주세요.

끝나면 마지막 메시지는 학생에게 보여 줄 보고만 한국어 마크다운으로 써 주세요(아이패드에 그대로 떠요):
추가된 단원 제목, 섹션 수, 문제·카드 수, 시험 범위 반영, 눈여겨볼 점, 처리 못 한 파일과 올리는 방법. 앱 주소는 빼 주세요.`;
  }

  private async run(j: Job): Promise<string> {
    const claude = await findClaude();
    if (!claude) throw new Error('노트북에 Claude Code가 없어요');
    const dir = this.courseFolder(j.courseId);
    if (!dir) throw new Error('과목 폴더를 찾지 못했어요');
    await this.flats(j);
    const work = path.join(WORK, j.id);
    const shots = path.join(work, 'shots');
    await fs.mkdir(shots, { recursive: true });
    const args = ['-p', '--output-format', 'stream-json', '--verbose', '--permission-mode', 'auto', '--add-dir', this.so, '--add-dir', work];
    // For testing the flow without Claude: DUMBO_CLAUDE may name a .mjs script that plays its part.
    const [cmd, pre] = /\.mjs$/i.test(claude) ? [process.execPath, [claude]] : [claude, []];
    return await new Promise<string>((resolve, reject) => {
      const ch = spawn(cmd, [...pre, ...args], { cwd: dir, env: { ...cleanEnv(), PYTHONIOENCODING: 'utf-8' }, windowsHide: true });
      this.child = ch;
      let buf = '';
      let result: { is_error?: boolean; result?: string; subtype?: string } | null = null;
      let err = '';
      let lastSave = 0;
      const logFile = path.join(work, 'stream.jsonl');
      const timer = setTimeout(() => ch.kill(), LIMIT);
      ch.stdout.on('data', (d: Buffer) => {
        fs.appendFile(logFile, d).catch(() => {});
        buf += d.toString('utf8');
        let nl: number;
        while ((nl = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (!line) continue;
          try {
            const ev = JSON.parse(line);
            if (ev.type === 'result') result = ev;
            else if (ev.type === 'assistant')
              for (const c of ev.message?.content ?? []) {
                if (c.type !== 'tool_use') continue;
                j.steps = (j.steps ?? 0) + 1;
                j.doing = describe(c.name, c.input);
              }
          } catch {
            /* not a JSON line */
          }
        }
        if (Date.now() - lastSave > 10_000) {
          lastSave = Date.now();
          this.save().catch(() => {});
        }
      });
      ch.stderr.on('data', (d: Buffer) => (err = (err + d.toString('utf8')).slice(-2000)));
      ch.on('error', (e) => reject(e));
      ch.on('close', (code) => {
        clearTimeout(timer);
        this.child = null;
        const r = result as { is_error?: boolean; result?: string; subtype?: string } | null;
        if (r && !r.is_error && r.result) return resolve(r.result.trim());
        const msg = r?.result || err.trim().split(/\r?\n/).slice(-3).join(' ') || `Claude가 끝나지 않았어요 (${code})`;
        reject(new Error(/auth|log ?in|credential/i.test(msg) ? '노트북에서 Claude Code 로그인이 필요해요' : msg));
      });
      ch.stdin.end(this.prompt(j, dir, shots));
    });
  }
}

/** A few words on what a tool call does, for the iPad's progress line. */
function describe(name: string, input: Record<string, unknown> = {}): string {
  const s = (v: unknown) => String(v ?? '');
  const base = (p: unknown) => path.basename(s(p));
  switch (name) {
    case 'Read':
      return `읽는 중 · ${base(input.file_path)}`;
    case 'Write':
    case 'Edit':
      return `쓰는 중 · ${base(input.file_path)}`;
    case 'Bash': {
      const c = s(input.command);
      if (/ingest\.py/.test(c)) return '자료 정리 (ingest)';
      if (/new_course\.py/.test(c)) return '학습앱 만들기';
      if (/validate\.py/.test(c)) return '검사 (validate)';
      if (/build\.py/.test(c)) return '빌드';
      if (/smoke\.mjs/.test(c)) return '동작 확인 (smoke)';
      if (/shot\.mjs/.test(c)) return '화면 찍기';
      return '명령 실행';
    }
    case 'Agent':
    case 'Task':
      return `하위 작업 · ${s(input.description).slice(0, 40)}`;
    case 'Glob':
    case 'Grep':
      return '찾는 중';
    case 'Skill':
      return '스킬 불러오기';
    default:
      return name;
  }
}
