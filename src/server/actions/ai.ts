"use server";

import { and, eq, gt, inArray, lt, ne } from "drizzle-orm";
import { headers } from "next/headers";
import { z } from "zod";
import { AiBadResponseError, AiRefusedError } from "@/lib/ai/client";
import { estimateDuration, explainMove, parseTask } from "@/lib/ai/assistant";
import { formatLocal, type MoveFacts, type ParsedTask } from "@/lib/ai/prompts";
import { auth } from "@/lib/auth";
import { db } from "@/lib/db/client";
import { calendarEvents, replanRuns, scheduledBlocks, tasks, userSettings } from "@/lib/db/schema";
import { eventBlocksTime } from "@/lib/google/normalize";
import { localDate } from "@/lib/scheduler/time-zone";

/**
 * Optional AI helpers for the UI. Claude only interprets text and phrases
 * explanations: these actions never change the schedule themselves. A parsed
 * task goes through the normal task-create flow (and its re-plan) once the
 * user confirms it.
 */

export type ActionResult<T> = { ok: true; data: T } | { ok: false; error: string };

const ParseTaskInput = z.object({ text: z.string().trim().min(1).max(500) });
const EstimateInput = z.object({ title: z.string().trim().min(1).max(200), notes: z.string().trim().max(2000).nullish() });
const ExplainInput = z.object({ runId: z.uuid(), itemIndex: z.number().int().min(0) });

/** "finish report by Friday, ~2 hrs, important" -> task fields to review before saving. */
export async function parseTaskAction(input: unknown): Promise<ActionResult<ParsedTask>> {
  const parsed = ParseTaskInput.safeParse(input);
  if (!parsed.success) return { ok: false, error: "Type a short to-do note (up to 500 characters)." };
  return run(async (userId) => parseTask(parsed.data.text, new Date(), await getTimeZone(userId)));
}

/** Suggests a duration in minutes for a task, with a one-line reason. */
export async function estimateDurationAction(input: unknown): Promise<ActionResult<{ minutes: number; reason: string }>> {
  const parsed = EstimateInput.safeParse(input);
  if (!parsed.success) return { ok: false, error: "A task title is required." };
  return run(() => estimateDuration(parsed.data.title, parsed.data.notes ?? null));
}

/** Explains one line of a re-plan's "what moved" summary. */
export async function explainMoveAction(input: unknown): Promise<ActionResult<string>> {
  const parsed = ExplainInput.safeParse(input);
  if (!parsed.success) return { ok: false, error: "Invalid request." };
  return run(async (userId) => {
    const facts = await loadMoveFacts(userId, parsed.data.runId, parsed.data.itemIndex);
    if (!facts) throw new NotFoundError();
    return explainMove(facts);
  });
}

class NotFoundError extends Error {}

/** Signed-in check plus friendly errors, so raw exceptions never reach the browser. */
async function run<T>(fn: (userId: string) => Promise<T>): Promise<ActionResult<T>> {
  const session = await auth.api.getSession({ headers: await headers() });
  if (!session) return { ok: false, error: "Please sign in again." };
  try {
    return { ok: true, data: await fn(session.user.id) };
  } catch (err) {
    if (err instanceof NotFoundError) return { ok: false, error: "That change is no longer available." };
    if (err instanceof AiRefusedError || err instanceof AiBadResponseError) return { ok: false, error: err.message };
    console.error("AI helper failed", err);
    return { ok: false, error: "The AI assistant isn't available right now. Try again in a moment." };
  }
}

async function getTimeZone(userId: string): Promise<string> {
  const [s] = await db
    .select({ timeZone: userSettings.timeZone })
    .from(userSettings)
    .where(eq(userSettings.userId, userId))
    .limit(1);
  return s?.timeZone ?? "UTC";
}

/**
 * The facts behind one moved item: what triggered the re-plan, and what now
 * sits in the task's old time. Only the user's own run is readable.
 */
async function loadMoveFacts(userId: string, runId: string, itemIndex: number): Promise<MoveFacts | null> {
  const [runRow] = await db
    .select({ trigger: replanRuns.trigger, movedItems: replanRuns.movedItems, flaggedTasks: replanRuns.flaggedTasks })
    .from(replanRuns)
    .where(and(eq(replanRuns.id, runId), eq(replanRuns.userId, userId)))
    .limit(1);
  const item = runRow?.movedItems[itemIndex];
  if (!runRow || !item) return null;

  const [settings] = await db
    .select({ timeZone: userSettings.timeZone, blockingCalendarIds: userSettings.blockingCalendarIds })
    .from(userSettings)
    .where(eq(userSettings.userId, userId))
    .limit(1);
  const timeZone = settings?.timeZone ?? "UTC";

  const nowInOldSlot: MoveFacts["nowInOldSlot"] = [];
  if (item.from) {
    const from = { start: new Date(item.from.start), end: new Date(item.from.end) };

    const blocks = await db
      .select({ title: tasks.title, priority: tasks.priority, deadline: tasks.deadline })
      .from(scheduledBlocks)
      .innerJoin(tasks, eq(tasks.id, scheduledBlocks.taskId))
      .where(
        and(
          eq(scheduledBlocks.userId, userId),
          ne(scheduledBlocks.taskId, item.taskId),
          lt(scheduledBlocks.start, from.end),
          gt(scheduledBlocks.end, from.start),
        ),
      );
    for (const b of blocks) {
      nowInOldSlot.push({
        title: b.title,
        kind: "task",
        priority: b.priority,
        deadline: b.deadline ? formatLocal(b.deadline, timeZone) : null,
      });
    }

    const day = localDate(from.start, timeZone);
    const events = await db
      .select({
        title: calendarEvents.title,
        isAllDay: calendarEvents.isAllDay,
        start: calendarEvents.start,
        end: calendarEvents.end,
        startDate: calendarEvents.startDate,
        endDate: calendarEvents.endDate,
        status: calendarEvents.status,
        responseStatus: calendarEvents.responseStatus,
        transparency: calendarEvents.transparency,
        isAppManaged: calendarEvents.isAppManaged,
      })
      .from(calendarEvents)
      .where(
        and(
          eq(calendarEvents.userId, userId),
          inArray(calendarEvents.calendarId, settings?.blockingCalendarIds ?? ["primary"]),
        ),
      );
    for (const e of events) {
      if (!eventBlocksTime(e)) continue;
      const overlaps = e.isAllDay
        ? Boolean(e.startDate && e.endDate && e.startDate <= day && day < e.endDate)
        : Boolean(e.start && e.end && e.start < from.end && e.end > from.start);
      if (overlaps) nowInOldSlot.push({ title: e.title ?? "(no title)", kind: "event" });
    }
  }

  return {
    title: item.title,
    partLabel: item.partCount > 1 ? `part ${item.partIndex} of ${item.partCount}` : null,
    from: item.from ? formatLocal(new Date(item.from.start), timeZone) : null,
    to: item.to ? formatLocal(new Date(item.to.start), timeZone) : null,
    trigger: runRow.trigger,
    nowInOldSlot,
    flagReason: runRow.flaggedTasks.find((f) => f.taskId === item.taskId)?.reason ?? null,
  };
}
