// Weeks of a semester ("3주차"). Used by the app and by the laptop server (no DOM here).
// Lectures live in week folders on the laptop: <학기>\<과목>\<N주차>\<강의>.pdf, the same
// folders study-os reads ("이번주 반영해줘").

const DAY = 86_400_000;

function mondayOf(t: number): number {
  const d = new Date(t);
  d.setHours(0, 0, 0, 0);
  d.setDate(d.getDate() - ((d.getDay() + 6) % 7));
  return d.getTime();
}

const ymd = (t: number) => {
  const d = new Date(t);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

/** Usual first day of the semester a date falls in: the week of 2 March (1학기) or 2 September (2학기). */
export function defaultStart(t: number): string {
  const d = new Date(t);
  const m = d.getMonth() + 1;
  const y = m === 1 ? d.getFullYear() - 1 : d.getFullYear();
  const startMonth = m >= 2 && m <= 7 ? 3 : 9;
  return ymd(mondayOf(new Date(y, startMonth - 1, 2).getTime()));
}

/** Week number (1-based) of time `t` in a semester starting `start` (YYYY-MM-DD). */
export function weekNo(t: number, start?: string): number {
  const s = start && /^\d{4}-\d{2}-\d{2}$/.test(start) ? new Date(start + 'T00:00:00').getTime() : new Date(defaultStart(t) + 'T00:00:00').getTime();
  return Math.max(1, Math.floor((mondayOf(t) - mondayOf(s)) / (7 * DAY)) + 1);
}

export const weekName = (n: number) => `${n}주차`;

/** 3 for "3주차", "Week 3", "W03"; null if the name has no week number. */
export function weekNum(name: string | undefined): number | null {
  if (!name) return null;
  const m = name.match(/(\d{1,2})\s*주\s*차/) ?? name.match(/week\s*(\d{1,2})/i) ?? name.match(/^w\s*(\d{1,2})\b/i);
  return m ? Number(m[1]) : null;
}

/** Week folders in order: numbered weeks first, then the rest by name. */
export function byWeek(a: string | undefined, b: string | undefined): number {
  const na = weekNum(a);
  const nb = weekNum(b);
  if (na !== null && nb !== null && na !== nb) return na - nb;
  if ((na === null) !== (nb === null)) return na === null ? 1 : -1;
  return (a ?? '').localeCompare(b ?? '', 'ko', { numeric: true });
}
