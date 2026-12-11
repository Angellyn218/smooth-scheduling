import "server-only";
import { and, desc, eq, gt, inArray, isNull, or, sql } from "drizzle-orm";
import { after } from "next/server";
import { db } from "@/lib/db/client";
import type { Database } from "@/lib/db/client";
import type { FlaggedTask, MovedItem, ReplanTrigger, TaskChange, TimeRange } from "@/lib/db/models";
import { calendarEvents, replanRuns, scheduledBlocks, tasks, userSettings } from "@/lib/db/schema";
import { schedule } from "@/lib/scheduler/schedule";
import type { Interval, MovedItem as SchedulerMovedItem } from "@/lib/scheduler/types";
import { syncBlocksToGoogle } from "./google-write-back";
import { buildScheduleInput, planBlockChanges, sameFlags } from "./replan-plan";

/** Keeps all-day events (plain dates) until their day is over in every time zone. */
const ALL_DAY_MARGIN_MS = 24 * 60 * 60 * 1000;

export type ReplanResult = {
  /** The saved replan_runs row, or null when nothing moved and the flags didn't change. */
  runId: string | null;
  moved: MovedItem[];
  flagged: FlaggedTask[];
  /** Google events whose blocks were removed; the write-back deletes them. */
  deletedGoogleEventIds: string[];
  /** Blocks that changed and need writing to Google. */
  pendingWrites: number;
};

/**
 * Re-plans one user's schedule: load -> scheduler -> save (CLAUDE.md, re-plan flow).
 *
 * Database only, so callers never wait on Google. Follow it with
 * syncBlocksToGoogle, or call replanAndSyncInBackground.
 *
 * Runs in one transaction under a per-user lock, so overlapping re-plans (a
 * burst of webhooks, a task edit during the cron) run one after another. A
 * re-plan with nothing new to place is a no-op, so repeats are harmless.
 */
export async function replan(userId: string, trigger: ReplanTrigger, now: Date = new Date()): Promise<ReplanResult> {
  return db.transaction((tx) => replanInTransaction(tx, userId, trigger, now));
}

/** Takes the per-user re-plan lock. Call it before changing tasks, so the change and its re-plan are one step. */
export async function lockUserSchedule(tx: Database, userId: string): Promise<void> {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`replan:${userId}`}))`);
}

/**
 * replan() inside the caller's transaction, so a task change and its re-plan
 * commit together. Pass the change so it can be undone (US-19).
 */
export async function replanInTransaction(
  tx: Database,
  userId: string,
  trigger: ReplanTrigger,
  now: Date,
  options: { taskChange?: TaskChange } = {},
): Promise<ReplanResult> {
  await lockUserSchedule(tx, userId);

  await tx.insert(userSettings).values({ userId }).onConflictDoNothing();
  const [settings] = await tx.select().from(userSettings).where(eq(userSettings.userId, userId)).limit(1);
  if (!settings) throw new Error(`No settings for user ${userId}`);

  const allDayAfter = new Date(now.getTime() - ALL_DAY_MARGIN_MS).toISOString().slice(0, 10);
  const events = await tx
    .select({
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
        inArray(calendarEvents.calendarId, settings.blockingCalendarIds),
        or(gt(calendarEvents.end, now), gt(calendarEvents.endDate, allDayAfter)),
      ),
    );

  const openTasks = await tx
    .select({
      id: tasks.id,
      title: tasks.title,
      remainingMinutes: tasks.remainingMinutes,
      priority: tasks.priority,
      deadline: tasks.deadline,
      splittable: tasks.splittable,
      sortOrder: tasks.sortOrder,
      isLocked: tasks.isLocked,
      lockedStart: tasks.lockedStart,
      lockedEnd: tasks.lockedEnd,
    })
    .from(tasks)
    .where(and(eq(tasks.userId, userId), eq(tasks.status, "todo"), isNull(tasks.deletedAt)));

  const blocks = await tx
    .select({
      id: scheduledBlocks.id,
      taskId: scheduledBlocks.taskId,
      title: tasks.title,
      start: scheduledBlocks.start,
      end: scheduledBlocks.end,
      partIndex: scheduledBlocks.partIndex,
      partCount: scheduledBlocks.partCount,
      googleEventId: scheduledBlocks.googleEventId,
    })
    .from(scheduledBlocks)
    .innerJoin(tasks, eq(tasks.id, scheduledBlocks.taskId))
    .where(eq(scheduledBlocks.userId, userId));

  const result = schedule(buildScheduleInput(now, settings, events, openTasks, blocks));
  const changes = planBlockChanges(blocks, result.placements);

  const moved = result.moved.map(toJsonMovedItem);
  const flagged: FlaggedTask[] = result.flagged;

  // History for "what moved" (US-18) and undo (US-19). Saved for every task
  // change (so it can be undone), and otherwise only when something moved or
  // the flags changed, so repeat webhooks and the daily cron don't fill the
  // table with copies.
  const [lastRun] = await tx
    .select({ flaggedTasks: replanRuns.flaggedTasks })
    .from(replanRuns)
    .where(eq(replanRuns.userId, userId))
    .orderBy(desc(replanRuns.createdAt))
    .limit(1);
  let runId: string | null = null;
  if (options.taskChange || moved.length || !sameFlags(lastRun?.flaggedTasks ?? [], flagged)) {
    const [run] = await tx
      .insert(replanRuns)
      .values({
        userId,
        trigger,
        snapshotBefore: {
          blocks: blocks.map((b) => ({ ...toRange(b), taskId: b.taskId, partIndex: b.partIndex, partCount: b.partCount, googleEventId: b.googleEventId })),
        },
        movedItems: moved,
        flaggedTasks: flagged,
        taskChange: options.taskChange ?? null,
      })
      .returning({ id: replanRuns.id });
    runId = run?.id ?? null;
  }

  if (changes.deletes.length) {
    await tx.delete(scheduledBlocks).where(inArray(scheduledBlocks.id, changes.deletes.map((d) => d.id)));
  }
  for (const { id, placement: p } of changes.updates) {
    await tx
      .update(scheduledBlocks)
      .set({
        start: p.start,
        end: p.end,
        partIndex: p.partIndex,
        partCount: p.partCount,
        syncStatus: "pending",
        syncError: null,
        replanRunId: runId,
      })
      .where(eq(scheduledBlocks.id, id));
  }
  if (changes.inserts.length) {
    await tx.insert(scheduledBlocks).values(
      changes.inserts.map((p) => ({
        userId,
        taskId: p.taskId,
        start: p.start,
        end: p.end,
        partIndex: p.partIndex,
        partCount: p.partCount,
        syncStatus: "pending" as const,
        replanRunId: runId,
      })),
    );
  }

  return {
    runId,
    moved,
    flagged,
    deletedGoogleEventIds: changes.deletes.flatMap((d) => (d.googleEventId ? [d.googleEventId] : [])),
    pendingWrites: changes.updates.length + changes.inserts.length,
  };
}

/**
 * Re-plans now and writes the changes to Google after the response is sent,
 * so the UI shows the new plan without waiting on the Google API.
 * For server actions and route handlers.
 */
export async function replanAndSyncInBackground(userId: string, trigger: ReplanTrigger): Promise<ReplanResult> {
  const result = await replan(userId, trigger);
  writeBackInBackground(userId, result);
  return result;
}

/** Sends a re-plan's changes to Google after the response, if there are any. */
export function writeBackInBackground(userId: string, result: ReplanResult): void {
  if (!result.pendingWrites && !result.deletedGoogleEventIds.length) return;
  const writeBack = () =>
    syncBlocksToGoogle(userId, { deletedGoogleEventIds: result.deletedGoogleEventIds }).catch((err) =>
      console.error("Google write-back failed", { userId, err }),
    );
  try {
    after(writeBack);
  } catch {
    // Outside a Next.js request (e.g. a script): just run it.
    void writeBack();
  }
}

const toIso = (d: Date) => d.toISOString();
const toRange = (i: Interval): TimeRange => ({ start: toIso(i.start), end: toIso(i.end) });

function toJsonMovedItem(m: SchedulerMovedItem): MovedItem {
  return {
    taskId: m.taskId,
    title: m.title,
    partIndex: m.partIndex,
    partCount: m.partCount,
    from: m.from ? toRange(m.from) : null,
    to: m.to ? toRange(m.to) : null,
  };
}
