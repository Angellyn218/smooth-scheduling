import type { calendar_v3 } from "googleapis";
import { eventBlocksTime, normalizeEvent } from "./normalize";

/**
 * Pure planning for incremental Google Calendar sync: given the changes Google
 * returned and the rows we already store, decide what to upsert, what to
 * delete, and whether the user's availability changed (i.e. a re-plan is due).
 * No I/O, so it's unit-testable.
 */

/** The calendar_events columns sync writes (everything except id/userId/timestamps). */
export type CalendarEventRow = {
  googleEventId: string;
  calendarId: string;
  title: string | null;
  isAllDay: boolean;
  start: Date | null;
  end: Date | null;
  startDate: string | null;
  endDate: string | null;
  transparency: "opaque" | "transparent";
  responseStatus: "needsAction" | "declined" | "tentative" | "accepted" | null;
  status: "confirmed" | "tentative" | "cancelled";
  isAppManaged: boolean;
  recurringEventId: string | null;
  googleUpdatedAt: Date | null;
};

export type SyncPlan = {
  upserts: CalendarEventRow[];
  /** googleEventIds to delete. */
  deletes: string[];
  /** True if any change could move free time, so the scheduler should re-run. */
  availabilityChanged: boolean;
};

const RESPONSE_STATUSES = new Set(["needsAction", "declined", "tentative", "accepted"]);
const EVENT_STATUSES = new Set(["confirmed", "tentative", "cancelled"]);

/**
 * Converts a Google event to a storable row. Returns null for events we don't
 * store: cancelled ones, malformed ones, and ones that ended before `keepAfter`
 * (past events never affect scheduling).
 */
export function toCalendarEventRow(
  e: calendar_v3.Schema$Event,
  calendarId: string,
  keepAfter: Date,
): CalendarEventRow | null {
  const n = normalizeEvent(e, calendarId);
  if (!n || n.status === "cancelled") return null;

  if (n.isAllDay) {
    if (!n.startDate || !n.endDate) return null;
    // endDate is exclusive. Compare as dates; keepAfter's built-in margin
    // covers any time zone offset.
    if (n.endDate <= keepAfter.toISOString().slice(0, 10)) return null;
  } else {
    if (!n.start || !n.end) return null;
    if (n.end <= keepAfter) return null;
  }

  return {
    googleEventId: n.googleEventId,
    calendarId,
    title: n.title,
    isAllDay: n.isAllDay,
    start: n.start,
    end: n.end,
    startDate: n.startDate,
    endDate: n.endDate,
    transparency: n.transparency,
    responseStatus:
      n.responseStatus && RESPONSE_STATUSES.has(n.responseStatus)
        ? (n.responseStatus as CalendarEventRow["responseStatus"])
        : null,
    status: EVENT_STATUSES.has(n.status) ? (n.status as CalendarEventRow["status"]) : "confirmed",
    isAppManaged: n.isAppManaged,
    recurringEventId: n.recurringEventId,
    googleUpdatedAt: n.updated,
  };
}

export function rowBlocksTime(row: CalendarEventRow): boolean {
  return eventBlocksTime(row);
}

/** True if the time-relevant fields of two rows differ. */
function timeShapeChanged(a: CalendarEventRow, b: CalendarEventRow): boolean {
  return (
    a.isAllDay !== b.isAllDay ||
    a.start?.getTime() !== b.start?.getTime() ||
    a.end?.getTime() !== b.end?.getTime() ||
    a.startDate !== b.startDate ||
    a.endDate !== b.endDate
  );
}

/** Whether replacing `before` with `after` (either may be absent) can change free time. */
export function affectsAvailability(
  before: CalendarEventRow | undefined,
  after: CalendarEventRow | undefined,
): boolean {
  const blockedBefore = before ? rowBlocksTime(before) : false;
  const blocksAfter = after ? rowBlocksTime(after) : false;
  if (blockedBefore !== blocksAfter) return true;
  if (!blockedBefore) return false; // didn't block before or after
  return before && after ? timeShapeChanged(before, after) : false;
}

/**
 * Plans the writes for one incremental sync page set.
 *
 * Idempotent: replaying the same changes against the resulting state yields
 * no availability change, so duplicate webhook notifications don't re-plan.
 * Stale data is skipped: if the stored row is newer (by Google's `updated`),
 * the change is ignored.
 */
export function planIncrementalSync(
  items: calendar_v3.Schema$Event[],
  existing: ReadonlyMap<string, CalendarEventRow>,
  calendarId: string,
  keepAfter: Date,
): SyncPlan {
  // Google can list the same event twice across pages; the last one wins.
  const latest = new Map<string, calendar_v3.Schema$Event>();
  for (const e of items) if (e.id) latest.set(e.id, e);

  const upserts: CalendarEventRow[] = [];
  const deletes: string[] = [];
  let availabilityChanged = false;

  for (const [id, e] of latest) {
    const before = existing.get(id);
    const updated = e.updated ? new Date(e.updated) : null;
    if (before?.googleUpdatedAt && updated && updated < before.googleUpdatedAt) continue;

    const after = toCalendarEventRow(e, calendarId, keepAfter) ?? undefined;
    if (after) upserts.push(after);
    else if (before) deletes.push(id);

    if (affectsAvailability(before, after)) availabilityChanged = true;
  }

  return { upserts, deletes, availabilityChanged };
}

/** Plans a full sync: every surviving event becomes a row; nothing else is kept. */
export function planFullSync(
  items: calendar_v3.Schema$Event[],
  calendarId: string,
  keepAfter: Date,
): CalendarEventRow[] {
  const rows = new Map<string, CalendarEventRow>();
  for (const e of items) {
    if (!e.id) continue;
    const row = toCalendarEventRow(e, calendarId, keepAfter);
    // Later entries win, including a later cancellation of an earlier entry.
    if (row) rows.set(e.id, row);
    else rows.delete(e.id);
  }
  return [...rows.values()];
}
