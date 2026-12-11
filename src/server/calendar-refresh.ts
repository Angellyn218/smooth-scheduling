import "server-only";
import { and, eq } from "drizzle-orm";
import { after } from "next/server";
import { db } from "@/lib/db/client";
import { calendarEvents, userSettings } from "@/lib/db/schema";
import { getFreeBusy, isFreeBusyOnly, listCalendars } from "@/lib/google/calendar";
import { GoogleNotConnectedError } from "@/lib/google/client";
import { freeBusyChanged, freeBusyEventRows, type BusyInterval } from "@/lib/google/free-busy";
import { syncCalendar } from "@/lib/google/sync";
import { syncBlocksToGoogle } from "./google-write-back";
import { replan, type ReplanResult } from "./replan";

const DAY_MS = 24 * 60 * 60 * 1000;

export type RefreshResult = {
  /** True if any calendar's busy time changed; the caller should re-plan. */
  availabilityChanged: boolean;
  calendarsChecked: number;
  errors: number;
  notConnected: boolean;
};

/**
 * Splits the user's blocking calendars by how the app can read them: full
 * event sync, or busy times only (calendars shared as "see only free/busy").
 * "primary" is the user's own calendar. One Google call (the calendar list).
 */
export async function classifyCalendars(
  userId: string,
  calendarIds: string[],
): Promise<{ eventCalendars: string[]; freeBusyCalendars: string[] }> {
  const calendars = await listCalendars(userId);
  const roleOf = (id: string) =>
    (id === "primary" ? calendars.find((c) => c.isPrimary) : calendars.find((c) => c.id === id))?.accessRole ?? "reader";
  const eventCalendars: string[] = [];
  const freeBusyCalendars: string[] = [];
  for (const id of calendarIds) (isFreeBusyOnly({ accessRole: roleOf(id) }) ? freeBusyCalendars : eventCalendars).push(id);
  return { eventCalendars, freeBusyCalendars };
}

/**
 * Brings the local copy of every blocking calendar up to date (US-25):
 * - normal calendars: an incremental sync (only what changed since last time)
 * - free/busy-only calendars: busy times for the planning window, saved as
 *   calendar_events rows so re-plans can read them without calling Google
 *
 * Always records calendarCheckedAt when done, even on errors, so the UI's
 * "Checking your calendar…" indicator stops. Errors are isolated per calendar.
 */
export async function refreshCalendars(userId: string, now: Date = new Date()): Promise<RefreshResult> {
  const result: RefreshResult = { availabilityChanged: false, calendarsChecked: 0, errors: 0, notConnected: false };
  const startedAt = Date.now();
  try {
    await db.insert(userSettings).values({ userId }).onConflictDoNothing();
    const [settings] = await db
      .select({ blockingCalendarIds: userSettings.blockingCalendarIds, planningWindowDays: userSettings.planningWindowDays })
      .from(userSettings)
      .where(eq(userSettings.userId, userId))
      .limit(1);
    const { eventCalendars, freeBusyCalendars } = await classifyCalendars(userId, settings?.blockingCalendarIds ?? ["primary"]);

    for (const calendarId of eventCalendars) {
      try {
        const synced = await syncCalendar(userId, calendarId, now);
        result.calendarsChecked++;
        if (synced.availabilityChanged) result.availabilityChanged = true;
      } catch (err) {
        if (err instanceof GoogleNotConnectedError) throw err;
        result.errors++;
        console.error("Calendar sync failed", { userId, calendarId, err });
      }
    }

    if (freeBusyCalendars.length) {
      // One day past the window, so a time-zone offset never leaves the last day uncovered.
      const until = new Date(now.getTime() + ((settings?.planningWindowDays ?? 7) + 1) * DAY_MS);
      for (const fb of await getFreeBusy(userId, freeBusyCalendars, now, until)) {
        // A calendar Google couldn't read keeps its last saved busy times rather than looking free.
        if (fb.errors.length) {
          result.errors++;
          console.warn("FreeBusy returned errors", { userId, calendarId: fb.calendarId, errors: fb.errors });
          continue;
        }
        result.calendarsChecked++;
        if (await saveBusyTimes(userId, fb.calendarId, fb.busy)) result.availabilityChanged = true;
      }
    }
  } catch (err) {
    if (!(err instanceof GoogleNotConnectedError)) throw err;
    result.notConnected = true;
  } finally {
    await db.update(userSettings).set({ calendarCheckedAt: new Date() }).where(eq(userSettings.userId, userId));
  }
  console.info("Calendar check done", { userId, ...result, ms: Date.now() - startedAt });
  return result;
}

/** Replaces a free/busy calendar's saved busy times. Returns true if they changed. */
async function saveBusyTimes(userId: string, calendarId: string, busy: BusyInterval[]): Promise<boolean> {
  const rows = freeBusyEventRows(calendarId, busy);
  return db.transaction(async (tx) => {
    const where = and(eq(calendarEvents.userId, userId), eq(calendarEvents.calendarId, calendarId));
    const saved = await tx.select({ id: calendarEvents.googleEventId }).from(calendarEvents).where(where);
    if (!freeBusyChanged(saved.map((s) => s.id), rows)) return false;
    await tx.delete(calendarEvents).where(where);
    if (rows.length) await tx.insert(calendarEvents).values(rows.map((r) => ({ ...r, userId })));
    return true;
  });
}

/**
 * After a task change, once the response is sent:
 * 1. check Google for calendar changes the app hasn't heard about yet
 *    (refreshCalendars), and re-plan again if free time changed
 * 2. write every change to Google
 *
 * The UI already shows the first plan. It polls calendarCheckedAt (see
 * getCalendarCheckStatusAction) and refreshes if this step moved anything.
 */
export function checkCalendarsInBackground(userId: string, firstPlan: ReplanResult): void {
  const work = async () => {
    const deleted = [...firstPlan.deletedGoogleEventIds];
    try {
      const refreshed = await refreshCalendars(userId);
      if (refreshed.availabilityChanged) {
        const second = await replan(userId, "google_webhook");
        deleted.push(...second.deletedGoogleEventIds);
        console.info("Re-planned after calendar check", { userId, moved: second.moved.length, flagged: second.flagged.length });
      }
    } catch (err) {
      console.error("Background calendar check failed", { userId, err });
    }
    await syncBlocksToGoogle(userId, { deletedGoogleEventIds: deleted });
  };
  const task = () => work().catch((err) => console.error("Background Google write-back failed", { userId, err }));
  try {
    after(task);
  } catch {
    // Outside a Next.js request (e.g. a script): just run it.
    void task();
  }
}
