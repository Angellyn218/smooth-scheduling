import "server-only";
import { and, eq, inArray, sql } from "drizzle-orm";
import { db } from "@/lib/db/client";
import { calendarEvents, googleSyncState } from "@/lib/db/schema";
import { listEventChanges, SyncTokenExpiredError } from "./calendar";
import { planFullSync, planIncrementalSync, type CalendarEventRow } from "./sync-plan";

/**
 * Past events never affect scheduling. Keep a 1-day margin so all-day events
 * (stored as plain dates) survive in every time zone until the day is over.
 */
const KEEP_MARGIN_MS = 24 * 60 * 60 * 1000;

/** Postgres caps a statement at 65,535 parameters; ~15 columns per row. */
const INSERT_CHUNK = 500;

export type SyncResult = {
  mode: "full" | "incremental";
  upserted: number;
  deleted: number;
  /** True if free time may have changed; the caller should trigger a re-plan. */
  availabilityChanged: boolean;
};

/**
 * Syncs one Google calendar into calendar_events (US-25).
 *
 * Uses the stored sync token for an incremental sync. Falls back to a full sync
 * when there's no token yet or Google says it expired (410).
 *
 * Safe to run twice for the same notification: the second run gets no changes
 * (or the same changes, which the planner treats as no-ops), so it never
 * re-plans or double-writes. Concurrent runs are safe too: upserts never
 * overwrite a row with an older Google `updated` time.
 */
export async function syncCalendar(userId: string, calendarId: string, now: Date = new Date()): Promise<SyncResult> {
  const keepAfter = new Date(now.getTime() - KEEP_MARGIN_MS);

  const [state] = await db
    .select({ syncToken: googleSyncState.syncToken })
    .from(googleSyncState)
    .where(and(eq(googleSyncState.userId, userId), eq(googleSyncState.calendarId, calendarId)))
    .limit(1);

  if (state?.syncToken) {
    try {
      return await incrementalSync(userId, calendarId, state.syncToken, keepAfter);
    } catch (err) {
      if (!(err instanceof SyncTokenExpiredError)) throw err;
      // Token expired: Google says to wipe local state and re-sync from scratch.
    }
  }

  return fullSync(userId, calendarId, keepAfter, now);
}

async function incrementalSync(
  userId: string,
  calendarId: string,
  syncToken: string,
  keepAfter: Date,
): Promise<SyncResult> {
  const { items, nextSyncToken } = await listEventChanges(userId, calendarId, { syncToken });
  const ids = [...new Set(items.map((e) => e.id).filter((id): id is string => Boolean(id)))];

  return db.transaction(async (tx) => {
    const existingRows: CalendarEventRow[] = ids.length
      ? await tx
          .select(rowColumns)
          .from(calendarEvents)
          .where(
            and(
              eq(calendarEvents.userId, userId),
              eq(calendarEvents.calendarId, calendarId),
              inArray(calendarEvents.googleEventId, ids),
            ),
          )
      : [];
    const existing = new Map(existingRows.map((r) => [r.googleEventId, r]));

    const plan = planIncrementalSync(items, existing, calendarId, keepAfter);

    for (const chunk of chunks(plan.upserts, INSERT_CHUNK)) {
      await tx
        .insert(calendarEvents)
        .values(chunk.map((r) => ({ ...r, userId })))
        .onConflictDoUpdate({
          target: [calendarEvents.userId, calendarEvents.calendarId, calendarEvents.googleEventId],
          set: excludedSet,
          // Never overwrite a row with older Google data (concurrent syncs).
          setWhere: sql`${calendarEvents.googleUpdatedAt} is null
            or excluded.google_updated_at is null
            or excluded.google_updated_at >= ${calendarEvents.googleUpdatedAt}`,
        });
    }

    if (plan.deletes.length) {
      await tx
        .delete(calendarEvents)
        .where(
          and(
            eq(calendarEvents.userId, userId),
            eq(calendarEvents.calendarId, calendarId),
            inArray(calendarEvents.googleEventId, plan.deletes),
          ),
        );
    }

    await saveSyncToken(tx, userId, calendarId, nextSyncToken);

    return {
      mode: "incremental" as const,
      upserted: plan.upserts.length,
      deleted: plan.deletes.length,
      availabilityChanged: plan.availabilityChanged,
    };
  });
}

async function fullSync(userId: string, calendarId: string, keepAfter: Date, now: Date): Promise<SyncResult> {
  const { items, nextSyncToken } = await listEventChanges(userId, calendarId, { timeMin: keepAfter });
  const rows = planFullSync(items, calendarId, keepAfter);

  return db.transaction(async (tx) => {
    const removed = await tx
      .delete(calendarEvents)
      .where(and(eq(calendarEvents.userId, userId), eq(calendarEvents.calendarId, calendarId)))
      .returning({ id: calendarEvents.id });

    for (const chunk of chunks(rows, INSERT_CHUNK)) {
      await tx.insert(calendarEvents).values(chunk.map((r) => ({ ...r, userId })));
    }

    await saveSyncToken(tx, userId, calendarId, nextSyncToken, now);

    return {
      mode: "full" as const,
      upserted: rows.length,
      deleted: removed.length,
      // Local state was rebuilt from scratch; always re-plan.
      availabilityChanged: true,
    };
  });
}

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

async function saveSyncToken(tx: Tx, userId: string, calendarId: string, syncToken: string, fullSyncAt?: Date) {
  const set = fullSyncAt ? { syncToken, lastFullSyncAt: fullSyncAt } : { syncToken };
  await tx
    .insert(googleSyncState)
    .values({ userId, calendarId, ...set })
    .onConflictDoUpdate({ target: [googleSyncState.userId, googleSyncState.calendarId], set });
}

/** Columns selected back into CalendarEventRow shape. */
const rowColumns = {
  googleEventId: calendarEvents.googleEventId,
  calendarId: calendarEvents.calendarId,
  title: calendarEvents.title,
  isAllDay: calendarEvents.isAllDay,
  start: calendarEvents.start,
  end: calendarEvents.end,
  startDate: calendarEvents.startDate,
  endDate: calendarEvents.endDate,
  transparency: calendarEvents.transparency,
  responseStatus: calendarEvents.responseStatus,
  status: calendarEvents.status,
  isAppManaged: calendarEvents.isAppManaged,
  recurringEventId: calendarEvents.recurringEventId,
  googleUpdatedAt: calendarEvents.googleUpdatedAt,
};

/** On conflict, take every synced column from the incoming row. */
const excludedSet = {
  title: sql`excluded.title`,
  isAllDay: sql`excluded.is_all_day`,
  start: sql`excluded.start`,
  end: sql`excluded."end"`,
  startDate: sql`excluded.start_date`,
  endDate: sql`excluded.end_date`,
  transparency: sql`excluded.transparency`,
  responseStatus: sql`excluded.response_status`,
  status: sql`excluded.status`,
  isAppManaged: sql`excluded.is_app_managed`,
  recurringEventId: sql`excluded.recurring_event_id`,
  googleUpdatedAt: sql`excluded.google_updated_at`,
  updatedAt: sql`now()`,
};

function* chunks<T>(arr: T[], size: number): Generator<T[]> {
  for (let i = 0; i < arr.length; i += size) yield arr.slice(i, i + size);
}
