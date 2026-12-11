"use server";

import { eq } from "drizzle-orm";
import { headers } from "next/headers";
import { z } from "zod";
import { auth } from "@/lib/auth";
import { db } from "@/lib/db/client";
import { userSettings } from "@/lib/db/schema";
import { checkCalendarsInBackground } from "@/server/calendar-refresh";
import type { FlaggedTask, MovedItem } from "@/lib/db/models";
import type { ReplanResult } from "@/server/replan";
import {
  NothingToUndoError,
  TaskNotFoundError,
  completeTask,
  createTask,
  deleteTask,
  lockTask,
  undoLastChange,
  unlockTask,
  updateTask,
} from "@/server/task-service";

/**
 * Task actions for the UI (US-17). Each one changes the task, re-plans in the
 * same step, and returns the "what moved" summary (US-18) for the toast.
 *
 * After the response, a background step checks Google for calendar changes the
 * app hasn't heard about yet, re-plans again if free time changed, and writes
 * everything to Google. The UI never waits on it, but must show a "Checking
 * your calendar…" indicator and poll getCalendarCheckStatusAction until it's
 * done, then refresh the schedule (step 8).
 */

export type ReplanSummary = {
  runId: string | null;
  moved: MovedItem[];
  flagged: FlaggedTask[];
  /** Pass to getCalendarCheckStatusAction to know when the background check is done. */
  calendarCheckStartedAt: string;
};
export type TaskActionResult<T = { taskId: string }> =
  | { ok: true; data: T & { replan: ReplanSummary } }
  | { ok: false; error: string };

const Id = z.uuid();
const Title = z.string().trim().min(1).max(200);
const Notes = z.string().trim().max(2000).nullable();
const Duration = z.number().int().min(1).max(24 * 60);
const Priority = z.number().int().min(1).max(5);
const IsoDate = z.iso.datetime({ offset: true }).transform((s) => new Date(s));

const CreateInput = z.object({
  title: Title,
  notes: Notes.optional(),
  durationMinutes: Duration,
  priority: Priority.optional(),
  deadline: IsoDate.nullable().optional(),
  splittable: z.boolean().optional(),
});

const UpdateInput = z.object({
  id: Id,
  title: Title.optional(),
  notes: Notes.optional(),
  durationMinutes: Duration.optional(),
  priority: Priority.optional(),
  deadline: IsoDate.nullable().optional(),
  splittable: z.boolean().optional(),
});

const IdInput = z.object({ id: Id });
const LockInput = z.object({ id: Id, start: IsoDate, end: IsoDate.nullable().optional() });

export async function createTaskAction(input: unknown): Promise<TaskActionResult> {
  const parsed = CreateInput.safeParse(input);
  if (!parsed.success) return invalid(parsed.error);
  return run((userId) => createTask(userId, parsed.data));
}

export async function updateTaskAction(input: unknown): Promise<TaskActionResult> {
  const parsed = UpdateInput.safeParse(input);
  if (!parsed.success) return invalid(parsed.error);
  const { id, ...edits } = parsed.data;
  return run((userId) => updateTask(userId, id, edits));
}

export async function completeTaskAction(input: unknown): Promise<TaskActionResult> {
  const parsed = IdInput.safeParse(input);
  if (!parsed.success) return invalid(parsed.error);
  return run((userId) => completeTask(userId, parsed.data.id));
}

export async function deleteTaskAction(input: unknown): Promise<TaskActionResult> {
  const parsed = IdInput.safeParse(input);
  if (!parsed.success) return invalid(parsed.error);
  return run((userId) => deleteTask(userId, parsed.data.id));
}

/** US-26: dragging a task to a time locks it there. */
export async function lockTaskAction(input: unknown): Promise<TaskActionResult> {
  const parsed = LockInput.safeParse(input);
  if (!parsed.success) return invalid(parsed.error);
  return run((userId) => lockTask(userId, parsed.data.id, parsed.data.start, parsed.data.end ?? null));
}

export async function unlockTaskAction(input: unknown): Promise<TaskActionResult> {
  const parsed = IdInput.safeParse(input);
  if (!parsed.success) return invalid(parsed.error);
  return run((userId) => unlockTask(userId, parsed.data.id));
}

/** US-19: one-step undo of the latest task change. */
export async function undoAction(): Promise<TaskActionResult<{ message: string }>> {
  return run((userId) => undoLastChange(userId));
}

const CheckStatusInput = z.object({ since: z.iso.datetime({ offset: true }) });

/**
 * Whether the background calendar check started at `since` has finished. The UI
 * polls this every second or two after a task action; when `done`, it reloads
 * the schedule, which may include extra moves from new Google events.
 */
export async function getCalendarCheckStatusAction(input: unknown): Promise<{ ok: true; done: boolean } | { ok: false; error: string }> {
  const parsed = CheckStatusInput.safeParse(input);
  if (!parsed.success) return { ok: false, error: "Invalid request." };
  const session = await auth.api.getSession({ headers: await headers() });
  if (!session) return { ok: false, error: "Please sign in again." };
  const [s] = await db
    .select({ checkedAt: userSettings.calendarCheckedAt })
    .from(userSettings)
    .where(eq(userSettings.userId, session.user.id))
    .limit(1);
  return { ok: true, done: Boolean(s?.checkedAt && s.checkedAt >= new Date(parsed.data.since)) };
}

function invalid(error: z.ZodError): { ok: false; error: string } {
  return { ok: false, error: error.issues[0]?.message ?? "Invalid input." };
}

/** Signed-in check, background Google write-back, and friendly errors. */
async function run<T extends { replan: ReplanResult }>(
  fn: (userId: string) => Promise<T>,
): Promise<{ ok: true; data: Omit<T, "replan"> & { replan: ReplanSummary } } | { ok: false; error: string }> {
  const session = await auth.api.getSession({ headers: await headers() });
  if (!session) return { ok: false, error: "Please sign in again." };
  const userId = session.user.id;
  try {
    const calendarCheckStartedAt = new Date().toISOString();
    const result = await fn(userId);
    checkCalendarsInBackground(userId, result.replan);
    const { runId, moved, flagged } = result.replan;
    return { ok: true, data: { ...result, replan: { runId, moved, flagged, calendarCheckStartedAt } } };
  } catch (err) {
    if (err instanceof TaskNotFoundError || err instanceof NothingToUndoError || err instanceof RangeError) {
      return { ok: false, error: err.message };
    }
    console.error("Task action failed", { userId, err });
    return { ok: false, error: "Something went wrong. Please try again." };
  }
}
