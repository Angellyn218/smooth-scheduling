import "server-only";
import { randomBytes, randomUUID } from "node:crypto";
import type { calendar_v3 } from "googleapis";
import { getCalendarClient } from "./client";
import { APP_MARKER_KEY, normalizeEvent, type NormalizedEvent } from "./normalize";

import { chunkCalendarIds, parseFreeBusyResponse, type CalendarFreeBusy } from "./free-busy";

export { APP_MARKER_KEY, normalizeEvent, type NormalizedEvent } from "./normalize";
export { isFreeBusyOnly, type BusyInterval, type CalendarFreeBusy } from "./free-busy";

export type GoogleCalendarSummary = {
  id: string;
  name: string;
  isPrimary: boolean;
  accessRole: string; // "owner" | "writer" | "reader" | "freeBusyReader"
};

export type TaskBlockEventInput = {
  title: string;
  start: Date;
  end: Date;
  taskId: string;
  blockId: string;
  partIndex: number; // 1-based
  partCount: number;
};

/* ------------------------------------------------------------------ */
/* Reading                                                             */
/* ------------------------------------------------------------------ */

export async function listCalendars(userId: string): Promise<GoogleCalendarSummary[]> {
  const cal = await getCalendarClient(userId);
  const out: GoogleCalendarSummary[] = [];
  let pageToken: string | undefined;

  do {
    const res = await cal.calendarList.list({ pageToken, maxResults: 250 });
    for (const c of res.data.items ?? []) {
      if (!c.id) continue;
      out.push({
        id: c.id,
        name: c.summaryOverride ?? c.summary ?? c.id,
        isPrimary: Boolean(c.primary),
        accessRole: c.accessRole ?? "reader",
      });
    }
    pageToken = res.data.nextPageToken ?? undefined;
  } while (pageToken);

  return out;
}

/**
 * Lists events in a time window (e.g. now → now + 7 days) for one calendar.
 * Recurring events are expanded into single instances.
 *
 * MVP approach: re-fetch the 7-day window on every re-plan. It's cheap at this
 * size. Incremental sync with syncTokens can come later as an optimization.
 */
export async function listEventsInWindow(
  userId: string,
  calendarId: string,
  timeMin: Date,
  timeMax: Date,
): Promise<NormalizedEvent[]> {
  const cal = await getCalendarClient(userId);
  const out: NormalizedEvent[] = [];
  let pageToken: string | undefined;

  do {
    const res = await cal.events.list({
      calendarId,
      timeMin: timeMin.toISOString(),
      timeMax: timeMax.toISOString(),
      singleEvents: true,
      orderBy: "startTime",
      showDeleted: false,
      maxResults: 250,
      pageToken,
    });
    for (const e of res.data.items ?? []) {
      const n = normalizeEvent(e, calendarId);
      if (n) out.push(n);
    }
    pageToken = res.data.nextPageToken ?? undefined;
  } while (pageToken);

  return out;
}

/**
 * Reads busy intervals for calendars you can only see free/busy for
 * (accessRole "freeBusyReader"; see isFreeBusyOnly). Returns one entry per
 * calendar, in input order. Queries in groups of 50, Google's per-request limit.
 *
 * A calendar Google can't read comes back with `errors`, not as free; the
 * caller decides what to do with it. A failed request (auth, quota) throws.
 *
 * Note: FreeBusy omits events marked "show as free", which includes most
 * all-day events, so US-22 can't be applied to these calendars.
 */
export async function getFreeBusy(
  userId: string,
  calendarIds: string[],
  timeMin: Date,
  timeMax: Date,
): Promise<CalendarFreeBusy[]> {
  if (timeMax <= timeMin) throw new Error("getFreeBusy: timeMax must be after timeMin");

  const cal = await getCalendarClient(userId);
  const out: CalendarFreeBusy[] = [];

  // Sequential, to keep Google quota use gentle.
  for (const ids of chunkCalendarIds(calendarIds)) {
    const res = await cal.freebusy.query({
      requestBody: {
        timeMin: timeMin.toISOString(),
        timeMax: timeMax.toISOString(),
        timeZone: "UTC",
        items: ids.map((id) => ({ id })),
      },
    });
    out.push(...parseFreeBusyResponse(res.data, ids));
  }

  return out;
}

/* ------------------------------------------------------------------ */
/* Incremental sync (sync tokens)                                      */
/* ------------------------------------------------------------------ */

/** Google answered 410 Gone: the sync token is no longer valid. Do a full sync. */
export class SyncTokenExpiredError extends Error {
  constructor() {
    super("Google sync token expired; a full sync is required");
    this.name = "SyncTokenExpiredError";
  }
}

export type EventChanges = {
  /** Raw changed events, including cancelled ones (status "cancelled"). */
  items: calendar_v3.Schema$Event[];
  /** Token for the next incremental request. Only present on the last page. */
  nextSyncToken: string;
};

/**
 * Lists event changes for one calendar, following every page.
 *
 * - `{ timeMin }`: full sync. Returns every event ending after timeMin, plus a
 *   sync token. (Google's own sync guide bounds the initial request this way.)
 * - `{ syncToken }`: incremental sync. Returns only what changed since that
 *   token, including deletions. Throws SyncTokenExpiredError on 410.
 *
 * Google forbids timeMin/timeMax/orderBy alongside a syncToken, and the other
 * parameters must match between the initial and incremental requests, so
 * keep `singleEvents` and `maxResults` identical across both modes.
 */
export async function listEventChanges(
  userId: string,
  calendarId: string,
  from: { syncToken: string } | { timeMin: Date },
): Promise<EventChanges> {
  const cal = await getCalendarClient(userId);
  const items: calendar_v3.Schema$Event[] = [];
  let pageToken: string | undefined;
  let nextSyncToken: string | undefined;

  try {
    do {
      const res = await cal.events.list({
        calendarId,
        singleEvents: true,
        maxResults: 250,
        pageToken,
        ...("syncToken" in from
          ? { syncToken: from.syncToken }
          : { timeMin: from.timeMin.toISOString() }),
      });
      items.push(...(res.data.items ?? []));
      pageToken = res.data.nextPageToken ?? undefined;
      nextSyncToken = res.data.nextSyncToken ?? undefined;
    } while (pageToken);
  } catch (err: unknown) {
    if ((err as { code?: number })?.code === 410) throw new SyncTokenExpiredError();
    throw err;
  }

  if (!nextSyncToken) throw new Error("Google did not return a nextSyncToken");
  return { items, nextSyncToken };
}

/* ------------------------------------------------------------------ */
/* Writing task blocks (only ever touches app-created events, US-24)   */
/* ------------------------------------------------------------------ */

function blockTitle(input: Pick<TaskBlockEventInput, "title" | "partIndex" | "partCount">) {
  return input.partCount > 1 ? `${input.title} (${input.partIndex}/${input.partCount})` : input.title;
}

/** Creates a Google event for a scheduled block. Returns the Google event ID. */
export async function createTaskBlockEvent(
  userId: string,
  calendarId: string,
  input: TaskBlockEventInput,
): Promise<string> {
  const cal = await getCalendarClient(userId);
  const res = await cal.events.insert({
    calendarId,
    requestBody: {
      summary: blockTitle(input),
      start: { dateTime: input.start.toISOString() },
      end: { dateTime: input.end.toISOString() },
      transparency: "opaque",
      extendedProperties: {
        private: {
          [APP_MARKER_KEY]: "true",
          taskId: input.taskId,
          blockId: input.blockId,
        },
      },
    },
  });
  if (!res.data.id) throw new Error("Google did not return an event ID");
  return res.data.id;
}

/**
 * Moves or renames a task block. Only call with googleEventIds stored on your
 * own ScheduledBlock rows, never with IDs of events the user created.
 */
export async function updateTaskBlockEvent(
  userId: string,
  calendarId: string,
  googleEventId: string,
  input: Pick<TaskBlockEventInput, "title" | "start" | "end" | "partIndex" | "partCount">,
): Promise<void> {
  const cal = await getCalendarClient(userId);
  await cal.events.patch({
    calendarId,
    eventId: googleEventId,
    requestBody: {
      summary: blockTitle(input),
      start: { dateTime: input.start.toISOString() },
      end: { dateTime: input.end.toISOString() },
    },
  });
}

/** Deletes a task block. Already-deleted events are treated as success. */
export async function deleteTaskBlockEvent(
  userId: string,
  calendarId: string,
  googleEventId: string,
): Promise<void> {
  const cal = await getCalendarClient(userId);
  try {
    await cal.events.delete({ calendarId, eventId: googleEventId });
  } catch (err: unknown) {
    const code = (err as { code?: number })?.code;
    if (code === 404 || code === 410) return;
    throw err;
  }
}

/* ------------------------------------------------------------------ */
/* Push notifications (US-25)                                          */
/* ------------------------------------------------------------------ */

export type WatchChannel = {
  channelId: string;
  resourceId: string;
  /** Per-channel secret Google echoes back in X-Goog-Channel-Token. Store it on the GoogleSyncState row. */
  channelToken: string;
  expiresAt: Date | null;
};

/**
 * Asks Google to notify the webhook when a calendar changes.
 * Generates a fresh secret token for this channel; persist the returned
 * channelId, resourceId, channelToken and expiresAt on the GoogleSyncState row
 * so the webhook can verify notifications. Channels expire, so renew from cron.
 * `address` must be a public HTTPS URL (use a tunnel such as ngrok in dev).
 */
export async function watchCalendar(
  userId: string,
  calendarId: string,
  address: string,
): Promise<WatchChannel> {
  const cal = await getCalendarClient(userId);
  const channelId = randomUUID();
  // Google caps channel tokens at 256 characters; 32 random bytes in base64url is 43.
  const channelToken = randomBytes(32).toString("base64url");
  const res = await cal.events.watch({
    calendarId,
    requestBody: { id: channelId, type: "web_hook", address, token: channelToken },
  });
  if (!res.data.resourceId) throw new Error("Google did not return a resourceId");
  return {
    channelId,
    channelToken,
    resourceId: res.data.resourceId,
    expiresAt: res.data.expiration ? new Date(Number(res.data.expiration)) : null,
  };
}

/** Stops a channel (call before renewing, or when the user disconnects). */
export async function stopChannel(userId: string, channelId: string, resourceId: string): Promise<void> {
  const cal = await getCalendarClient(userId);
  await cal.channels.stop({ requestBody: { id: channelId, resourceId } });
}
