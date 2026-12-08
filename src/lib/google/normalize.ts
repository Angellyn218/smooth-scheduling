import type { calendar_v3 } from "googleapis";

/**
 * Pure helpers for turning Google Calendar API events into app shapes.
 * No I/O here, so tests can import it directly.
 */

/** Private extended-property key marking events this app created (US-24). */
export const APP_MARKER_KEY = "autoScheduler";

/** A Google event normalized into the shape the scheduler needs. */
export type NormalizedEvent = {
  googleEventId: string;
  calendarId: string;
  title: string;
  isAllDay: boolean;
  /** Timed events only (UTC). Null for all-day events. */
  start: Date | null;
  end: Date | null;
  /** All-day events only, "YYYY-MM-DD"; endDate is exclusive (Google's convention). */
  startDate: string | null;
  endDate: string | null;
  status: string; // "confirmed" | "tentative" | "cancelled"
  transparency: "opaque" | "transparent";
  responseStatus: string | null; // your RSVP if you're an attendee
  isAppManaged: boolean;
  recurringEventId: string | null;
  updated: Date | null;
  /** Whether this event should block time for the scheduler. */
  blocksTime: boolean;
};

export function normalizeEvent(e: calendar_v3.Schema$Event, calendarId: string): NormalizedEvent | null {
  if (!e.id) return null;

  const isAllDay = Boolean(e.start?.date);
  const self = e.attendees?.find((a) => a.self);
  const responseStatus = self?.responseStatus ?? null;
  const transparency = e.transparency === "transparent" ? "transparent" : "opaque";
  const isAppManaged = e.extendedProperties?.private?.[APP_MARKER_KEY] === "true";
  const status = e.status ?? "confirmed";

  const blocksTime = eventBlocksTime({ status, responseStatus, isAppManaged, isAllDay, transparency });

  return {
    googleEventId: e.id,
    calendarId,
    title: e.summary ?? "(no title)",
    isAllDay,
    start: !isAllDay && e.start?.dateTime ? new Date(e.start.dateTime) : null,
    end: !isAllDay && e.end?.dateTime ? new Date(e.end.dateTime) : null,
    startDate: isAllDay ? (e.start?.date ?? null) : null,
    endDate: isAllDay ? (e.end?.date ?? null) : null,
    status,
    transparency,
    responseStatus,
    isAppManaged,
    recurringEventId: e.recurringEventId ?? null,
    updated: e.updated ? new Date(e.updated) : null,
    blocksTime,
  };
}

/**
 * What blocks time:
 * - never: cancelled events, events you declined, or the app's own task blocks
 *   (the scheduler places those itself)
 * - all-day events: always block (US-22). Google marks all-day events as
 *   "free" by default, so transparency is ignored for them on purpose.
 * - timed events: block unless marked "show as free"
 */
export function eventBlocksTime(e: {
  status: string;
  responseStatus: string | null;
  isAppManaged: boolean;
  isAllDay: boolean;
  transparency: string;
}): boolean {
  const excluded = e.status === "cancelled" || e.responseStatus === "declined" || e.isAppManaged;
  return !excluded && (e.isAllDay || e.transparency === "opaque");
}
