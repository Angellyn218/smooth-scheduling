/**
 * Minimal IANA time-zone helpers built on Intl, so the scheduler needs no
 * date library. Pure: same inputs, same outputs.
 */

const DAY_MS = 24 * 60 * 60 * 1000;
const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

const formatters = new Map<string, Intl.DateTimeFormat>();

function formatterFor(timeZone: string): Intl.DateTimeFormat {
  let f = formatters.get(timeZone);
  if (!f) {
    // Throws RangeError for an unknown zone, which is what we want.
    f = new Intl.DateTimeFormat("en-US", {
      timeZone,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
    formatters.set(timeZone, f);
  }
  return f;
}

/** The wall-clock time at `instant` in `timeZone`, encoded as if it were UTC (ms). */
function wallClockMs(instant: number, timeZone: string): number {
  const parts: Record<string, number> = {};
  for (const p of formatterFor(timeZone).formatToParts(new Date(instant))) {
    if (p.type !== "literal") parts[p.type] = Number(p.value);
  }
  return Date.UTC(parts.year!, parts.month! - 1, parts.day!, parts.hour!, parts.minute!, parts.second!);
}

/** UTC offset of `timeZone` at `instant`, in ms (e.g. -8h for Los Angeles in winter). */
function offsetMs(instant: number, timeZone: string): number {
  return wallClockMs(Math.floor(instant / 1000) * 1000, timeZone) - Math.floor(instant / 1000) * 1000;
}

function parseDate(date: string): [number, number, number] {
  const m = DATE_RE.exec(date);
  if (!m) throw new RangeError(`Invalid date "${date}", expected YYYY-MM-DD`);
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

/** The local calendar date ("YYYY-MM-DD") of `instant` in `timeZone`. */
export function localDate(instant: Date, timeZone: string): string {
  return new Date(wallClockMs(instant.getTime(), timeZone)).toISOString().slice(0, 10);
}

/** Adds whole calendar days to a "YYYY-MM-DD" date. */
export function addDays(date: string, days: number): string {
  const [y, m, d] = parseDate(date);
  return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10);
}

/**
 * The first instant of a local calendar day. Usually local midnight; on days
 * where a DST change skips midnight (e.g. America/Santiago), the first instant
 * that exists. If midnight happens twice, the first one.
 */
export function startOfLocalDay(date: string, timeZone: string): Date {
  const [y, m, d] = parseDate(date);
  const wallMidnight = Date.UTC(y, m - 1, d);

  // Offsets a day either side: DST changes are never less than 2 days apart,
  // so the true offset at the day's start is one of these two.
  const candidates = [
    wallMidnight - offsetMs(wallMidnight - DAY_MS, timeZone),
    wallMidnight - offsetMs(wallMidnight + DAY_MS, timeZone),
  ].filter((t) => localDate(new Date(t), timeZone) === date);

  if (candidates.length === 0) throw new RangeError(`Could not find the start of ${date} in ${timeZone}`);
  return new Date(Math.min(...candidates));
}

const TIME_RE = /^(\d{2}):(\d{2})$/;

/**
 * The UTC instant of a local wall-clock time ("YYYY-MM-DD" + "HH:mm") in `timeZone`.
 * A time skipped by a DST change maps to the instant just after the jump
 * (02:30 on a spring-forward night becomes 03:30); a time that happens twice
 * maps to the first one.
 */
export function localDateTimeToUtc(date: string, time: string, timeZone: string): Date {
  const [y, m, d] = parseDate(date);
  const t = TIME_RE.exec(time);
  if (!t || Number(t[1]) > 23 || Number(t[2]) > 59) throw new RangeError(`Invalid time "${time}", expected HH:mm`);
  const wall = Date.UTC(y, m - 1, d, Number(t[1]), Number(t[2]));

  const candidates = [wall - offsetMs(wall - DAY_MS, timeZone), wall - offsetMs(wall + DAY_MS, timeZone)];
  const exact = candidates.filter((c) => wallClockMs(c, timeZone) === wall);
  // No exact match means the time doesn't exist; the larger candidate lands just after the jump.
  return new Date(exact.length ? Math.min(...exact) : Math.max(...candidates));
}
