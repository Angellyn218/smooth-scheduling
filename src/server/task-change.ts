import type { TaskChange, TaskSnapshot } from "@/lib/db/models";

/**
 * Pure helpers for undo (US-19): snapshot a task before a change, and work out
 * how to put it back. No I/O, so they're unit-testable.
 */

/** The task columns a change can touch. */
export type TaskFields = {
  title: string;
  notes: string | null;
  durationMinutes: number;
  priority: number;
  deadline: Date | null;
  remainingMinutes: number;
  status: "todo" | "done" | "archived";
  completedAt: Date | null;
  isLocked: boolean;
  lockedStart: Date | null;
  lockedEnd: Date | null;
  splittable: boolean;
  deletedAt: Date | null;
  sortOrder: number;
};

const iso = (d: Date | null) => (d ? d.toISOString() : null);
const date = (s: string | null) => (s ? new Date(s) : null);

export function snapshotTask(t: TaskFields): TaskSnapshot {
  return {
    title: t.title,
    notes: t.notes,
    durationMinutes: t.durationMinutes,
    priority: t.priority,
    deadline: iso(t.deadline),
    remainingMinutes: t.remainingMinutes,
    status: t.status,
    completedAt: iso(t.completedAt),
    isLocked: t.isLocked,
    lockedStart: iso(t.lockedStart),
    lockedEnd: iso(t.lockedEnd),
    splittable: t.splittable,
    deletedAt: iso(t.deletedAt),
    sortOrder: t.sortOrder,
  };
}

export function fieldsFromSnapshot(s: TaskSnapshot): TaskFields {
  return {
    title: s.title,
    notes: s.notes,
    durationMinutes: s.durationMinutes,
    priority: s.priority,
    deadline: date(s.deadline),
    remainingMinutes: s.remainingMinutes,
    status: s.status,
    completedAt: date(s.completedAt),
    isLocked: s.isLocked,
    lockedStart: date(s.lockedStart),
    lockedEnd: date(s.lockedEnd),
    splittable: s.splittable,
    deletedAt: date(s.deletedAt),
    sortOrder: s.sortOrder,
  };
}

/**
 * The column values that reverse a change:
 * - undoing a create soft-deletes the new task (kept, so nothing is lost)
 * - undoing anything else puts every editable field back as it was
 */
export function undoValues(change: TaskChange, now: Date): Partial<TaskFields> {
  if (!change.before) return { deletedAt: now };
  return fieldsFromSnapshot(change.before);
}

/** "Undid: completed 'Write report'" for the toast. */
export function describeUndo(change: TaskChange, title: string): string {
  const verbs: Record<TaskChange["kind"], string> = {
    create: "adding",
    update: "editing",
    complete: "completing",
    delete: "deleting",
    lock: "locking",
    unlock: "unlocking",
  };
  return `Undid ${verbs[change.kind]} "${title}"`;
}

/**
 * Minutes still to do after a duration edit: the minutes already done stay done.
 * Clamped to [0, new duration].
 */
export function remainingAfterDurationChange(oldDuration: number, oldRemaining: number, newDuration: number): number {
  const done = oldDuration - oldRemaining;
  return Math.min(newDuration, Math.max(0, newDuration - done));
}
