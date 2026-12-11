import { eventBlocksTime } from "@/lib/google/normalize";
import type {
  BusyBlock,
  Placement,
  PreviousPlacement,
  ScheduleInput,
  SchedulerTask,
} from "@/lib/scheduler/types";

/**
 * Pure glue between database rows and the scheduler: builds its input, and
 * turns its output into block writes. No I/O, so it's unit-testable.
 */

export type SettingsRow = {
  timeZone: string;
  bufferMinutes: number;
  planningWindowDays: number;
  minChunkMinutes: number;
};

export type EventRow = {
  isAllDay: boolean;
  start: Date | null;
  end: Date | null;
  startDate: string | null;
  endDate: string | null;
  status: string;
  responseStatus: string | null;
  transparency: string;
  isAppManaged: boolean;
};

export type TaskRow = {
  id: string;
  title: string;
  remainingMinutes: number;
  priority: number;
  deadline: Date | null;
  splittable: boolean;
  sortOrder: number;
  isLocked: boolean;
  lockedStart: Date | null;
  lockedEnd: Date | null;
};

export type BlockRow = {
  id: string;
  taskId: string;
  /** Title of the block's task, even if the task is now done or deleted. */
  title: string;
  start: Date;
  end: Date;
  partIndex: number;
  partCount: number;
  googleEventId: string | null;
};

/** Calendar events that block time, as scheduler busy blocks. */
export function toBusyBlocks(events: EventRow[]): BusyBlock[] {
  const out: BusyBlock[] = [];
  for (const e of events) {
    // Skips cancelled, declined, "show as free" and the app's own task blocks.
    if (!eventBlocksTime(e)) continue;
    if (e.isAllDay && e.startDate && e.endDate) out.push({ kind: "allDay", startDate: e.startDate, endDate: e.endDate });
    else if (!e.isAllDay && e.start && e.end) out.push({ kind: "timed", start: e.start, end: e.end });
  }
  return out;
}

export function toSchedulerTask(t: TaskRow): SchedulerTask {
  return {
    id: t.id,
    title: t.title,
    remainingMinutes: t.remainingMinutes,
    priority: t.priority,
    deadline: t.deadline,
    splittable: t.splittable,
    sortOrder: t.sortOrder,
    locked: t.isLocked && t.lockedStart && t.lockedEnd ? { start: t.lockedStart, end: t.lockedEnd } : null,
  };
}

export function buildScheduleInput(
  now: Date,
  settings: SettingsRow,
  events: EventRow[],
  tasks: TaskRow[],
  blocks: BlockRow[],
): ScheduleInput {
  return {
    now,
    timeZone: settings.timeZone,
    windowDays: settings.planningWindowDays,
    bufferMinutes: settings.bufferMinutes,
    minChunkMinutes: settings.minChunkMinutes,
    events: toBusyBlocks(events),
    tasks: tasks.map(toSchedulerTask),
    previous: blocks.map(
      (b): PreviousPlacement => ({
        taskId: b.taskId,
        title: b.title,
        start: b.start,
        end: b.end,
        partIndex: b.partIndex,
        partCount: b.partCount,
      }),
    ),
  };
}

export type BlockUpdate = { id: string; placement: Placement };
export type BlockDelete = { id: string; googleEventId: string | null };

export type BlockChanges = {
  /** Existing rows whose time or part label changed. Their Google events need a patch. */
  updates: BlockUpdate[];
  /** New rows. Their Google events need creating. */
  inserts: Placement[];
  /** Rows to remove. Their Google events (if any) need deleting. */
  deletes: BlockDelete[];
};

const sameBlock = (b: BlockRow, p: Placement) =>
  b.start.getTime() === p.start.getTime() &&
  b.end.getTime() === p.end.getTime() &&
  b.partIndex === p.partIndex &&
  b.partCount === p.partCount;

/**
 * Turns the new plan into row writes, reusing existing rows so each block keeps
 * its Google event: a task's old and new blocks are paired in time order, the
 * same way the "what moved" summary pairs them. Unchanged rows are left alone.
 */
export function planBlockChanges(existing: BlockRow[], placements: Placement[]): BlockChanges {
  const byTask = <T extends { taskId: string; start: Date }>(xs: T[]) => {
    const m = new Map<string, T[]>();
    for (const x of xs) m.set(x.taskId, [...(m.get(x.taskId) ?? []), x]);
    for (const list of m.values()) list.sort((a, b) => a.start.getTime() - b.start.getTime());
    return m;
  };
  const before = byTask(existing);
  const after = byTask(placements);
  const changes: BlockChanges = { updates: [], inserts: [], deletes: [] };

  for (const taskId of new Set([...before.keys(), ...after.keys()])) {
    const rows = before.get(taskId) ?? [];
    const next = after.get(taskId) ?? [];
    for (let i = 0; i < Math.max(rows.length, next.length); i++) {
      const row = rows[i];
      const p = next[i];
      if (row && p) {
        if (!sameBlock(row, p)) changes.updates.push({ id: row.id, placement: p });
      } else if (p) {
        changes.inserts.push(p);
      } else if (row) {
        changes.deletes.push({ id: row.id, googleEventId: row.googleEventId });
      }
    }
  }
  return changes;
}

/** Whether two flag lists name the same tasks for the same reasons, in any order. */
export function sameFlags(
  a: { taskId: string; reason: string }[],
  b: { taskId: string; reason: string }[],
): boolean {
  const key = (xs: { taskId: string; reason: string }[]) => xs.map((f) => `${f.taskId}:${f.reason}`).sort().join("|");
  return key(a) === key(b);
}
