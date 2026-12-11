import "server-only";
import { and, eq, isNotNull, lt, ne, notInArray, sql } from "drizzle-orm";
import { db } from "@/lib/db/client";
import { calendarEvents, scheduledBlocks, tasks } from "@/lib/db/schema";
import { GoogleNotConnectedError } from "@/lib/google/client";
import { createTaskBlockEvent, deleteTaskBlockEvent, updateTaskBlockEvent } from "@/lib/google/calendar";

/** Task blocks are written to the user's primary calendar. */
const WRITE_CALENDAR_ID = "primary";

/**
 * An app-made Google event with no block is only deleted once it's this old,
 * so an event created a moment ago (whose block ID isn't saved yet) is never
 * mistaken for a leftover.
 */
const ORPHAN_GRACE_MS = 10 * 60 * 1000;

export type WriteBackResult = { created: number; updated: number; deleted: number; errors: number };

const errorCode = (err: unknown) => (err as { code?: number })?.code;

/**
 * Brings Google in line with scheduled_blocks, in the background (re-plan flow,
 * last step). Only ever touches events this app created (US-24).
 *
 * 1. Deletes the Google events of blocks a re-plan just removed.
 * 2. Creates or patches events for blocks marked pending (or that failed before).
 * 3. Deletes leftover app-made events that no block points to, e.g. if a
 *    previous write-back was cut off. Sync keeps calendar_events current, so
 *    this catches anything step 1 missed.
 *
 * Idempotent: safe to run again at any time. Runs under a per-user lock so two
 * write-backs never create duplicate events for one block. A block that changes
 * while its event is being written stays pending for the next run.
 */
export async function syncBlocksToGoogle(
  userId: string,
  hints: { deletedGoogleEventIds?: string[] } = {},
  now: Date = new Date(),
): Promise<WriteBackResult> {
  const result: WriteBackResult = { created: 0, updated: 0, deleted: 0, errors: 0 };

  await db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`google-write-back:${userId}`}))`);

    try {
      // 1. Events of removed blocks.
      for (const googleEventId of new Set(hints.deletedGoogleEventIds ?? [])) {
        await deleteEvent(googleEventId);
      }

      // 2. Pending and failed blocks.
      const dirty = await tx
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
        .where(and(eq(scheduledBlocks.userId, userId), ne(scheduledBlocks.syncStatus, "synced")));

      for (const b of dirty) {
        const input = { title: b.title, start: b.start, end: b.end, partIndex: b.partIndex, partCount: b.partCount };
        let googleEventId = b.googleEventId;
        try {
          if (googleEventId) {
            try {
              await updateTaskBlockEvent(userId, WRITE_CALENDAR_ID, googleEventId, input);
              result.updated++;
            } catch (err) {
              // The user deleted the event in Google: put it back.
              if (errorCode(err) !== 404 && errorCode(err) !== 410) throw err;
              googleEventId = null;
            }
          }
          if (!googleEventId) {
            googleEventId = await createTaskBlockEvent(userId, WRITE_CALENDAR_ID, { ...input, taskId: b.taskId, blockId: b.id });
            result.created++;
          }

          // Mark synced only if the block still has the times we wrote.
          await tx
            .update(scheduledBlocks)
            .set({ googleEventId, syncStatus: "synced", syncError: null, lastSyncedAt: now })
            .where(
              and(
                eq(scheduledBlocks.id, b.id),
                eq(scheduledBlocks.start, b.start),
                eq(scheduledBlocks.end, b.end),
                eq(scheduledBlocks.partIndex, b.partIndex),
                eq(scheduledBlocks.partCount, b.partCount),
              ),
            );
          // If it changed meanwhile, still save the event ID so the next run patches, not duplicates.
          await tx
            .update(scheduledBlocks)
            .set({ googleEventId })
            .where(and(eq(scheduledBlocks.id, b.id), ne(scheduledBlocks.syncStatus, "synced")));
        } catch (err) {
          if (err instanceof GoogleNotConnectedError) throw err;
          result.errors++;
          await tx
            .update(scheduledBlocks)
            .set({ googleEventId, syncStatus: "error", syncError: err instanceof Error ? err.message : String(err) })
            .where(eq(scheduledBlocks.id, b.id));
        }
      }

      // 3. Leftover app-made events.
      const known = await tx
        .select({ googleEventId: scheduledBlocks.googleEventId })
        .from(scheduledBlocks)
        .where(and(eq(scheduledBlocks.userId, userId), isNotNull(scheduledBlocks.googleEventId)));
      const knownIds = known.flatMap((k) => (k.googleEventId ? [k.googleEventId] : []));

      const orphans = await tx
        .select({ googleEventId: calendarEvents.googleEventId })
        .from(calendarEvents)
        .where(
          and(
            eq(calendarEvents.userId, userId),
            eq(calendarEvents.calendarId, WRITE_CALENDAR_ID),
            eq(calendarEvents.isAppManaged, true),
            lt(calendarEvents.googleUpdatedAt, new Date(now.getTime() - ORPHAN_GRACE_MS)),
            ...(knownIds.length ? [notInArray(calendarEvents.googleEventId, knownIds)] : []),
          ),
        );
      for (const { googleEventId } of orphans) await deleteEvent(googleEventId);
    } catch (err) {
      if (!(err instanceof GoogleNotConnectedError)) throw err;
      // Signed out of Google: everything stays pending until they sign in again.
      console.warn("Google write-back skipped: not connected", { userId });
    }

    async function deleteEvent(googleEventId: string) {
      try {
        await deleteTaskBlockEvent(userId, WRITE_CALENDAR_ID, googleEventId);
        await tx
          .delete(calendarEvents)
          .where(
            and(
              eq(calendarEvents.userId, userId),
              eq(calendarEvents.calendarId, WRITE_CALENDAR_ID),
              eq(calendarEvents.googleEventId, googleEventId),
            ),
          );
        result.deleted++;
      } catch (err) {
        if (err instanceof GoogleNotConnectedError) throw err;
        result.errors++;
        console.error("Deleting Google event failed", { userId, googleEventId, err });
      }
    }
  });

  return result;
}
