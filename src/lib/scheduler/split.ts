import type { Interval } from "./types";

const MINUTE_MS = 60 * 1000;

const lengthMinutes = (i: Interval) => Math.floor((i.end.getTime() - i.start.getTime()) / MINUTE_MS);
const chunkAt = (start: Date, minutes: number): Interval => ({
  start: new Date(start.getTime()),
  end: new Date(start.getTime() + minutes * MINUTE_MS),
});

/**
 * Fits `minutes` of work into free slots (sorted by start).
 *
 * 1. The earliest slot that holds the whole task.
 * 2. Otherwise, if splittable, chunks across slots from the earliest (US-08),
 *    none shorter than `minChunk` (US-10). A chunk is shortened when taking
 *    all of a slot would leave a final piece under `minChunk`.
 *
 * Returns null if the work doesn't fit completely: never a partial placement (US-11).
 */
export function fitTask(slots: Interval[], minutes: number, minChunk: number, splittable: boolean): Interval[] | null {
  const whole = slots.find((s) => lengthMinutes(s) >= minutes);
  if (whole) return [chunkAt(whole.start, minutes)];
  if (!splittable) return null;

  const chunks: Interval[] = [];
  let left = minutes;
  for (const s of slots) {
    let take = Math.min(lengthMinutes(s), left);
    if (left - take > 0 && left - take < minChunk) take = left - minChunk;
    if (take < minChunk) continue;
    chunks.push(chunkAt(s.start, take));
    left -= take;
    if (left === 0) return chunks;
  }
  return null;
}
