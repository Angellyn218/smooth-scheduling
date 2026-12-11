import "server-only";
import { and, desc, eq, isNotNull, isNull, max } from "drizzle-orm";
import { db, type Database } from "@/lib/db/client";
import type { Task, TaskChange, TaskChangeKind } from "@/lib/db/models";
import { replanRuns, tasks } from "@/lib/db/schema";
import { lockUserSchedule, replanInTransaction, type ReplanResult } from "./replan";
import { describeUndo, remainingAfterDurationChange, snapshotTask, undoValues } from "./task-change";

/**
 * Task changes (US-17) and one-step undo (US-19).
 *
 * Every change runs in one transaction with its re-plan, under the per-user
 * lock: the task is changed, the scheduler re-runs, and the re-plan record
 * stores what the task looked like before, so undo can put it back.
 * Database only; callers send the result to Google in the background.
 */

export class TaskNotFoundError extends Error {
  constructor() {
    super("That task no longer exists.");
    this.name = "TaskNotFoundError";
  }
}

export class NothingToUndoError extends Error {
  constructor() {
    super("There's nothing to undo.");
    this.name = "NothingToUndoError";
  }
}

export type TaskChangeResult = { taskId: string; replan: ReplanResult };

export type NewTaskInput = {
  title: string;
  notes?: string | null;
  durationMinutes: number;
  priority?: number;
  deadline?: Date | null;
  splittable?: boolean;
};

export type TaskEdits = Partial<{
  title: string;
  notes: string | null;
  durationMinutes: number;
  priority: number;
  deadline: Date | null;
  splittable: boolean;
}>;

/** Runs a change to an existing task, then re-plans in the same transaction. */
async function changeTask(
  userId: string,
  taskId: string,
  kind: TaskChangeKind,
  now: Date,
  mutate: (tx: Database, task: Task) => Promise<void>,
): Promise<TaskChangeResult> {
  return db.transaction(async (tx) => {
    await lockUserSchedule(tx, userId);
    const [task] = await tx
      .select()
      .from(tasks)
      .where(and(eq(tasks.id, taskId), eq(tasks.userId, userId), isNull(tasks.deletedAt)))
      .limit(1);
    if (!task) throw new TaskNotFoundError();

    await mutate(tx, task);
    const taskChange: TaskChange = { kind, taskId, before: snapshotTask(task) };
    return { taskId, replan: await replanInTransaction(tx, userId, "task_change", now, { taskChange }) };
  });
}

export async function createTask(userId: string, input: NewTaskInput, now: Date = new Date()): Promise<TaskChangeResult> {
  return db.transaction(async (tx) => {
    await lockUserSchedule(tx, userId);
    // New tasks go to the bottom of the manual list order.
    const [{ last } = { last: null }] = await tx
      .select({ last: max(tasks.sortOrder) })
      .from(tasks)
      .where(eq(tasks.userId, userId));

    const [created] = await tx
      .insert(tasks)
      .values({
        userId,
        title: input.title,
        notes: input.notes ?? null,
        durationMinutes: input.durationMinutes,
        remainingMinutes: input.durationMinutes,
        priority: input.priority ?? 3,
        deadline: input.deadline ?? null,
        splittable: input.splittable ?? true,
        sortOrder: (last ?? 0) + 1,
      })
      .returning({ id: tasks.id });
    if (!created) throw new Error("Task insert returned no row");

    const taskChange: TaskChange = { kind: "create", taskId: created.id, before: null };
    return { taskId: created.id, replan: await replanInTransaction(tx, userId, "task_change", now, { taskChange }) };
  });
}

export function updateTask(userId: string, taskId: string, edits: TaskEdits, now: Date = new Date()) {
  return changeTask(userId, taskId, "update", now, async (tx, task) => {
    const set: Partial<typeof tasks.$inferInsert> = { ...edits };
    if (edits.durationMinutes !== undefined && edits.durationMinutes !== task.durationMinutes) {
      set.remainingMinutes = remainingAfterDurationChange(task.durationMinutes, task.remainingMinutes, edits.durationMinutes);
    }
    await tx.update(tasks).set(set).where(eq(tasks.id, task.id));
  });
}

/** US-20: completing a task frees its time on the next re-plan. */
export function completeTask(userId: string, taskId: string, now: Date = new Date()) {
  return changeTask(userId, taskId, "complete", now, async (tx, task) => {
    await tx.update(tasks).set({ status: "done", completedAt: now }).where(eq(tasks.id, task.id));
  });
}

/** Soft delete, so undo can bring it back. */
export function deleteTask(userId: string, taskId: string, now: Date = new Date()) {
  return changeTask(userId, taskId, "delete", now, async (tx, task) => {
    await tx.update(tasks).set({ deletedAt: now }).where(eq(tasks.id, task.id));
  });
}

/**
 * US-04/US-26: fixes a task at a time (giving it a start time, or dragging it).
 * Without an end, it runs for the minutes still to do.
 */
export function lockTask(userId: string, taskId: string, start: Date, end: Date | null, now: Date = new Date()) {
  return changeTask(userId, taskId, "lock", now, async (tx, task) => {
    const minutes = task.remainingMinutes > 0 ? task.remainingMinutes : task.durationMinutes;
    const lockedEnd = end ?? new Date(start.getTime() + minutes * 60_000);
    if (lockedEnd <= start) throw new RangeError("A locked task must end after it starts.");
    await tx.update(tasks).set({ isLocked: true, lockedStart: start, lockedEnd }).where(eq(tasks.id, task.id));
  });
}

/** US-04: removing the start time makes it a flexible task again. */
export function unlockTask(userId: string, taskId: string, now: Date = new Date()) {
  return changeTask(userId, taskId, "unlock", now, async (tx, task) => {
    await tx.update(tasks).set({ isLocked: false, lockedStart: null, lockedEnd: null }).where(eq(tasks.id, task.id));
  });
}

/**
 * US-19: one-step undo. Reverses the most recent task change and re-plans, so
 * tasks move back unless the calendar changed meanwhile. Only the latest change
 * can be undone, once; calendar-driven re-plans are never undone (a new meeting
 * can't be "un-had"), but they don't block undoing the task change before them.
 */
export async function undoLastChange(userId: string, now: Date = new Date()): Promise<{ message: string; replan: ReplanResult }> {
  return db.transaction(async (tx) => {
    await lockUserSchedule(tx, userId);
    const [last] = await tx
      .select({ id: replanRuns.id, taskChange: replanRuns.taskChange, undoneAt: replanRuns.undoneAt })
      .from(replanRuns)
      .where(and(eq(replanRuns.userId, userId), isNotNull(replanRuns.taskChange)))
      .orderBy(desc(replanRuns.createdAt))
      .limit(1);
    const change = last?.taskChange;
    if (!last || !change || last.undoneAt) throw new NothingToUndoError();

    const [task] = await tx
      .select({ id: tasks.id, title: tasks.title })
      .from(tasks)
      .where(and(eq(tasks.id, change.taskId), eq(tasks.userId, userId)))
      .limit(1);
    if (!task) throw new NothingToUndoError();

    await tx.update(tasks).set(undoValues(change, now)).where(eq(tasks.id, task.id));
    await tx.update(replanRuns).set({ undoneAt: now }).where(eq(replanRuns.id, last.id));

    const replan = await replanInTransaction(tx, userId, "manual", now);
    return { message: describeUndo(change, change.before?.title ?? task.title), replan };
  });
}
