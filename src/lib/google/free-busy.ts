import type { calendar_v3 } from "googleapis";
import type { CalendarEventRow } from "./sync-plan";

/**
 * Pure helpers for the FreeBusy endpoint. No I/O here, so tests can import it directly.
 *
 * FreeBusy is for calendars you can only see free/busy for (accessRole
 * "freeBusyReader"), where events.list is refused. It returns busy intervals
 * only: no titles, no all-day flag, no "show as free" events.
 */

/** Google rejects a FreeBusy query with more than 50 calendars. */
export const FREE_BUSY_MAX_CALENDARS = 50;

/** One busy interval (UTC, end exclusive). */
export type BusyInterval = { start: Date; end: Date };

export type CalendarFreeBusy = {
  calendarId: string;
  busy: BusyInterval[];
  /**
   * Google's per-calendar error reasons (e.g. "notFound"). When present, `busy`
   * may be incomplete: treat the calendar as unknown, not as free.
   */
  errors: string[];
};

/** Whether a calendar must be read with FreeBusy instead of events.list. */
export function isFreeBusyOnly(calendar: { accessRole: string }): boolean {
  return calendar.accessRole === "freeBusyReader";
}

/** Splits calendar IDs into groups Google accepts in one query. Drops duplicates. */
export function chunkCalendarIds(calendarIds: string[], size = FREE_BUSY_MAX_CALENDARS): string[][] {
  const unique = [...new Set(calendarIds)];
  const chunks: string[][] = [];
  for (let i = 0; i < unique.length; i += size) chunks.push(unique.slice(i, i + size));
  return chunks;
}

/**
 * Turns a FreeBusy response into one entry per requested calendar, in request order.
 *
 * - A calendar missing from the response is reported with a "missing" error,
 *   never as free, so nothing silently gets scheduled over it.
 * - Malformed or empty intervals are dropped.
 * - Intervals are sorted by start.
 */
export function parseFreeBusyResponse(
  data: calendar_v3.Schema$FreeBusyResponse,
  requestedIds: string[],
): CalendarFreeBusy[] {
  return requestedIds.map((calendarId) => {
    const entry = data.calendars?.[calendarId];
    if (!entry) return { calendarId, busy: [], errors: ["missing"] };

    const busy: BusyInterval[] = [];
    for (const b of entry.busy ?? []) {
      if (!b.start || !b.end) continue;
      const start = new Date(b.start);
      const end = new Date(b.end);
      if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime()) || end <= start) continue;
      busy.push({ start, end });
    }
    busy.sort((a, b) => a.start.getTime() - b.start.getTime());

    const errors = (entry.errors ?? []).map((e) => e.reason ?? "unknown");
    return { calendarId, busy, errors };
  });
}

/** Prefix for the IDs of busy blocks saved from FreeBusy (they have no Google event ID). */
export const FREE_BUSY_ID_PREFIX = "freebusy:";

/**
 * Busy intervals as calendar_events rows, so re-plans read them like any other
 * event without calling Google. IDs come from the times, so the same busy
 * blocks always produce the same rows.
 */
export function freeBusyEventRows(calendarId: string, busy: BusyInterval[]): CalendarEventRow[] {
  return busy.map((b) => ({
    googleEventId: `${FREE_BUSY_ID_PREFIX}${b.start.toISOString()}/${b.end.toISOString()}`,
    calendarId,
    title: null,
    isAllDay: false,
    start: b.start,
    end: b.end,
    startDate: null,
    endDate: null,
    transparency: "opaque",
    responseStatus: null,
    status: "confirmed",
    isAppManaged: false,
    recurringEventId: null,
    googleUpdatedAt: null,
  }));
}

/** Whether saved busy rows differ from fresh ones (compared by their time-based IDs). */
export function freeBusyChanged(savedIds: string[], fresh: CalendarEventRow[]): boolean {
  const a = [...savedIds].sort().join("|");
  const b = fresh.map((r) => r.googleEventId).sort().join("|");
  return a !== b;
}
