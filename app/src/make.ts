// 「학습자료 만들기」 jobs: the laptop runs Claude Code on a week of a course and rebuilds the study app.
// This device only asks (sync.ts requestMake) and shows where each job is, with the report at the end.
import { kvGet, kvSet } from './store';

export interface Job {
  id: string;
  courseId: string;
  course: string;
  week: string;
  fresh: boolean; // the course had no study app: it is made first
  status: 'queued' | 'running' | 'done' | 'failed';
  created: number;
  started?: number;
  finished?: number;
  steps?: number;
  doing?: string;
  report?: string;
  error?: string;
}

let jobs: Job[] = [];
export const makeJobs = () => jobs;
export const makeActive = () => jobs.some((j) => j.status === 'queued' || j.status === 'running');

export async function loadJobs() {
  jobs = (await kvGet<Job[]>('make-jobs')) ?? [];
}

/** Take the laptop's list. Returns the jobs that finished since we last looked. */
export async function setJobs(next: Job[]): Promise<Job[]> {
  const before = new Map(jobs.map((j) => [j.id, j.status]));
  const finished = next.filter((j) => {
    const was = before.get(j.id);
    return (j.status === 'done' || j.status === 'failed') && (was === 'queued' || was === 'running');
  });
  jobs = next;
  await kvSet('make-jobs', jobs);
  return finished;
}

/** The latest job for a week of a course. */
export function jobFor(courseId: string, week: string): Job | undefined {
  let best: Job | undefined;
  for (const j of jobs) if (j.courseId === courseId && j.week === week && (!best || j.created > best.created)) best = j;
  return best;
}

const minutes = (ms: number) => Math.max(1, Math.round(ms / 60_000));

/** Short state for a button or a menu line. */
export function jobLabel(j: Job): string {
  switch (j.status) {
    case 'queued':
      return '만들기 대기 중';
    case 'running':
      return `만드는 중 · ${minutes(Date.now() - (j.started ?? j.created))}분`;
    case 'done':
      return '학습자료 만듦 · 보고';
    case 'failed':
      return '만들기 실패 · 보기';
  }
}
