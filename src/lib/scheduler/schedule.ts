import { computeFreeSlots, planningWindow } from "./availability";
import { diffPlacements } from "./moved";
import { isUrgent, rankTasks } from "./priority";
import { alignSlotStarts, fitTask } from "./split";
import type {
  BusyBlock,
  FlagReason,
  FlaggedTask,
  Interval,
  Placement,
  ScheduleInput,
  ScheduleResult,
  SchedulerTask,
} from "./types";

const MINUTE_MS = 60 * 1000;

/** Placed blocks start on quarter hours (:00, :15, :30, :45). */
export const START_STEP_MINUTES = 15;

/** US-13: urgent tasks aim to finish this long before their deadline. */
export const URGENT_MARGIN_MINUTES = 60;

/**
 * The scheduler's main entry. Pure and deterministic: same input, same plan.
 *
 * 1. Locked tasks stay exactly where they are (US-26) and block time.
 * 2. Blocks already in progress at `now` are kept, so the task you're working
 *    on doesn't jump; the rest of that task is placed after.
 * 3. Other tasks are placed one by one in priority order (see priority.ts),
 *    each in the earliest free time that fits, starting on a quarter hour, split if needed (US-08) and
 *    finished before its deadline (US-11). Urgent tasks aim to finish an hour
 *    early, falling back to the real deadline (US-13). Placing from scratch in
 *    priority order is what bumps lower-priority tasks later (US-15).
 * 4. Anything that can't be placed completely is flagged, never dropped (US-16).
 *
 * Events and buffers come from availability.ts; each placed task blocks time,
 * with buffers, for the tasks after it (US-07).
 */
export function schedule(input: ScheduleInput): ScheduleResult {
  validate(input);
  const { now, timeZone, windowDays, bufferMinutes, minChunkMinutes } = input;
  const windowStart = planningWindow(now, timeZone, windowDays).start;

  const busy: BusyBlock[] = [...input.events];
  const intervalsByTask = new Map<string, Interval[]>();
  const flagged: FlaggedTask[] = [];
  const addBlock = (taskId: string, i: Interval) => {
    intervalsByTask.set(taskId, [...(intervalsByTask.get(taskId) ?? []), i]);
    busy.push({ kind: "timed", start: i.start, end: i.end });
  };

  // 1. Locked tasks.
  const flexible: SchedulerTask[] = [];
  for (const t of input.tasks) {
    if (t.locked) addBlock(t.id, t.locked);
    else flexible.push(t);
  }

  // 2. Blocks in progress at `now`.
  const flexibleIds = new Set(flexible.map((t) => t.id));
  const pinnedMinutes = new Map<string, number>();
  for (const p of input.previous) {
    if (!flexibleIds.has(p.taskId) || p.start >= windowStart || p.end <= windowStart) continue;
    addBlock(p.taskId, { start: p.start, end: p.end });
    const ahead = Math.floor((p.end.getTime() - windowStart.getTime()) / MINUTE_MS);
    pinnedMinutes.set(p.taskId, (pinnedMinutes.get(p.taskId) ?? 0) + ahead);
  }

  // 3. Everything else, in priority order.
  for (const t of rankTasks(flexible, now)) {
    const minutes = t.remainingMinutes - (pinnedMinutes.get(t.id) ?? 0);
    if (minutes <= 0) continue;

    if (t.deadline && t.deadline <= windowStart) {
      flagged.push({ taskId: t.id, title: t.title, reason: "deadline_unreachable" });
      continue;
    }

    const free = alignSlotStarts(
      computeFreeSlots({ now, timeZone, windowDays, bufferMinutes, busy }),
      START_STEP_MINUTES,
    );
    const fitBy = (limit: Date | null) => fitTask(limit ? clipTo(free, limit) : free, minutes, minChunkMinutes, t.splittable);
    const withMargin =
      t.deadline && isUrgent(t, now) ? fitBy(new Date(t.deadline.getTime() - URGENT_MARGIN_MINUTES * MINUTE_MS)) : null;
    const chunks = withMargin ?? fitBy(t.deadline);

    if (chunks) {
      for (const c of chunks) addBlock(t.id, c);
    } else {
      flagged.push({ taskId: t.id, title: t.title, reason: flagReason(t, free, minutes, minChunkMinutes) });
    }
  }

  const placements = toPlacements(intervalsByTask);
  const titles = new Map(input.tasks.map((t) => [t.id, t.title]));
  return { placements, moved: diffPlacements(input.previous, placements, titles), flagged };
}

/** Why a task didn't fit: its deadline, an unsplittable length, or a full window. */
function flagReason(t: SchedulerTask, free: Interval[], minutes: number, minChunk: number): FlagReason {
  if (t.deadline && fitTask(free, minutes, minChunk, t.splittable)) return "deadline_unreachable";
  if (!t.splittable) return "no_gap_for_unsplittable";
  return "outside_planning_window";
}

/** Free slots cut off at `limit`. */
function clipTo(slots: Interval[], limit: Date): Interval[] {
  const out: Interval[] = [];
  for (const s of slots) {
    if (s.start >= limit) break;
    out.push({ start: s.start, end: s.end > limit ? limit : s.end });
  }
  return out;
}

/** Numbers each task's blocks in time order (US-09) and sorts everything by start. */
function toPlacements(intervalsByTask: Map<string, Interval[]>): Placement[] {
  const out: Placement[] = [];
  for (const [taskId, intervals] of intervalsByTask) {
    const sorted = [...intervals].sort((a, b) => a.start.getTime() - b.start.getTime());
    sorted.forEach((i, idx) =>
      out.push({ taskId, start: i.start, end: i.end, partIndex: idx + 1, partCount: sorted.length }),
    );
  }
  return out.sort(
    (a, b) => a.start.getTime() - b.start.getTime() || (a.taskId < b.taskId ? -1 : a.taskId > b.taskId ? 1 : 0),
  );
}

function validate(input: ScheduleInput): void {
  if (!Number.isInteger(input.minChunkMinutes) || input.minChunkMinutes < 1) {
    throw new RangeError(`minChunkMinutes must be a positive integer, got ${input.minChunkMinutes}`);
  }
  const seen = new Set<string>();
  for (const t of input.tasks) {
    if (seen.has(t.id)) throw new RangeError(`Duplicate task id "${t.id}"`);
    seen.add(t.id);
    if (!Number.isInteger(t.priority) || t.priority < 1 || t.priority > 5) {
      throw new RangeError(`Task "${t.id}": priority must be 1-5, got ${t.priority}`);
    }
    if (!Number.isInteger(t.remainingMinutes) || t.remainingMinutes < 0) {
      throw new RangeError(`Task "${t.id}": remainingMinutes must be a non-negative integer, got ${t.remainingMinutes}`);
    }
  }
}
