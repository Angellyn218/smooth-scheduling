import type { Interval, MovedItem, Placement, PreviousPlacement } from "./types";

const sameTime = (a: Interval, b: Interval) =>
  a.start.getTime() === b.start.getTime() && a.end.getTime() === b.end.getTime();

const byStart = <T extends Interval>(xs: T[]) => [...xs].sort((a, b) => a.start.getTime() - b.start.getTime());

function groupByTask<T extends Placement>(xs: T[]): Map<string, T[]> {
  const out = new Map<string, T[]>();
  for (const x of xs) out.set(x.taskId, [...(out.get(x.taskId) ?? []), x]);
  return out;
}

/**
 * The "what moved" summary (US-18): old -> new time for every block that changed.
 *
 * Parts of a task are paired in time order. `from: null` is a newly placed
 * block; `to: null` is a block taken off the calendar (completed, deleted,
 * flagged, or one fewer part). Blocks whose times didn't change are left out.
 * Sorted by time (new time, or old time for removed blocks), then task ID.
 */
export function diffPlacements(
  previous: PreviousPlacement[],
  next: Placement[],
  titles: ReadonlyMap<string, string>,
): MovedItem[] {
  const before = groupByTask(previous);
  const after = groupByTask(next);
  const items: MovedItem[] = [];

  for (const taskId of new Set([...before.keys(), ...after.keys()])) {
    const from = byStart(before.get(taskId) ?? []);
    const to = byStart(after.get(taskId) ?? []);
    const title = titles.get(taskId) ?? from[0]?.title ?? taskId;

    for (let i = 0; i < Math.max(from.length, to.length); i++) {
      const f = from[i];
      const t = to[i];
      if (f && t && sameTime(f, t)) continue;
      const label = t ?? f!;
      items.push({
        taskId,
        title,
        partIndex: label.partIndex,
        partCount: label.partCount,
        from: f ? { start: f.start, end: f.end } : null,
        to: t ? { start: t.start, end: t.end } : null,
      });
    }
  }

  const key = (m: MovedItem) => (m.to ?? m.from)!.start.getTime();
  return items.sort((a, b) => key(a) - key(b) || (a.taskId < b.taskId ? -1 : a.taskId > b.taskId ? 1 : 0));
}
