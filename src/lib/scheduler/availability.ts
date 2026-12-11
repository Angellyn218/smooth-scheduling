import { addDays, localDate, startOfLocalDay } from "./time-zone";
import type { AvailabilityInput, BusyBlock, Interval } from "./types";

const MINUTE_MS = 60 * 1000;

/**
 * The planning window: from `now` (rounded up to the next whole minute) to the
 * end of the last local day. `windowDays: 7` means today plus the next 6 days
 * in the user's time zone (US-28), so its length follows DST changes.
 */
export function planningWindow(now: Date, timeZone: string, windowDays: number): Interval {
  if (!Number.isInteger(windowDays) || windowDays < 1) {
    throw new RangeError(`windowDays must be a positive integer, got ${windowDays}`);
  }
  const start = new Date(Math.ceil(now.getTime() / MINUTE_MS) * MINUTE_MS);
  const end = startOfLocalDay(addDays(localDate(now, timeZone), windowDays), timeZone);
  return { start, end };
}

/**
 * Turns busy blocks into busy intervals in UTC.
 *
 * - Timed blocks grow by the buffer on both sides (US-06, US-07).
 * - All-day blocks cover whole local days with no buffer (US-22): they already
 *   end at midnight, and buffering would take time from the next day.
 * - Zero-length timed blocks are ignored: they take no time.
 */
export function busyIntervals(busy: BusyBlock[], timeZone: string, bufferMinutes: number): Interval[] {
  if (!Number.isInteger(bufferMinutes) || bufferMinutes < 0) {
    throw new RangeError(`bufferMinutes must be a non-negative integer, got ${bufferMinutes}`);
  }
  const bufferMs = bufferMinutes * MINUTE_MS;
  const out: Interval[] = [];

  for (const b of busy) {
    if (b.kind === "timed") {
      if (b.end.getTime() <= b.start.getTime()) continue;
      out.push({
        start: new Date(b.start.getTime() - bufferMs),
        end: new Date(b.end.getTime() + bufferMs),
      });
    } else {
      if (b.endDate <= b.startDate) continue;
      out.push({ start: startOfLocalDay(b.startDate, timeZone), end: startOfLocalDay(b.endDate, timeZone) });
    }
  }
  return out;
}

/** Sorts and merges overlapping or touching intervals. Does not mutate the input. */
export function mergeIntervals(intervals: Interval[]): Interval[] {
  const sorted = [...intervals].sort((a, b) => a.start.getTime() - b.start.getTime());
  const merged: Interval[] = [];
  for (const i of sorted) {
    const last = merged.at(-1);
    if (last && i.start.getTime() <= last.end.getTime()) {
      if (i.end.getTime() > last.end.getTime()) last.end = new Date(i.end.getTime());
    } else {
      merged.push({ start: new Date(i.start.getTime()), end: new Date(i.end.getTime()) });
    }
  }
  return merged;
}

/**
 * Free slots in the planning window: everything not covered by a busy block
 * or its buffer (US-27: no working hours in the MVP). Sorted, non-overlapping,
 * never empty-length.
 *
 * Slots may be shorter than the minimum chunk; filtering by task length is the
 * scheduler's job.
 */
export function computeFreeSlots(input: AvailabilityInput): Interval[] {
  const window = planningWindow(input.now, input.timeZone, input.windowDays);
  const busy = mergeIntervals(busyIntervals(input.busy, input.timeZone, input.bufferMinutes));

  const free: Interval[] = [];
  let cursor = window.start.getTime();
  const windowEnd = window.end.getTime();

  for (const b of busy) {
    if (cursor >= windowEnd) break;
    const bStart = b.start.getTime();
    const bEnd = b.end.getTime();
    if (bEnd <= cursor) continue;
    if (bStart > cursor) free.push({ start: new Date(cursor), end: new Date(Math.min(bStart, windowEnd)) });
    cursor = Math.max(cursor, bEnd);
  }
  if (cursor < windowEnd) free.push({ start: new Date(cursor), end: new Date(windowEnd) });

  return free;
}
