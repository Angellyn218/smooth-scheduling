import "server-only";
import { and, eq } from "drizzle-orm";
import { db } from "@/lib/db/client";
import { googleSyncState, userSettings } from "@/lib/db/schema";
import { stopChannel, watchCalendar } from "@/lib/google/calendar";
import { syncCalendar } from "@/lib/google/sync";
import { classifyCalendars } from "./calendar-refresh";

/**
 * Renew a watch channel when it has less than this long to live. 48h because
 * the renewal cron runs daily, and Vercel may fire it anywhere within the hour.
 */
const RENEW_BEFORE_MS = 48 * 60 * 60 * 1000;

export type CalendarConnectResult = {
  calendarId: string;
  /** Ran a sync because there was no sync token yet. */
  synced: boolean;
  /** "created": new channel; "kept": still valid; "skipped": no webhook URL configured. */
  watch: "created" | "kept" | "skipped";
  error?: string;
};

/** Per-instance guard so overlapping calls for one user don't create duplicate channels. */
const inFlight = new Map<string, Promise<CalendarConnectResult[]>>();

/**
 * Makes sure each of the user's blocking calendars is synced and watched (US-25),
 * except free/busy-only ones, which Google won't sync or watch.
 *
 * Idempotent and cheap when everything is already set up (one DB read per
 * calendar), so it's safe to call on every sign-in and from the daily cron to
 * renew expiring channels. Errors are isolated per calendar.
 */
export function connectGoogleCalendars(userId: string, now: Date = new Date()): Promise<CalendarConnectResult[]> {
  const running = inFlight.get(userId);
  if (running) return running;
  const run = connect(userId, now).finally(() => inFlight.delete(userId));
  inFlight.set(userId, run);
  return run;
}

async function connect(userId: string, now: Date): Promise<CalendarConnectResult[]> {
  // Free/busy-only calendars can't be synced or watched; refreshCalendars reads their busy times instead.
  const { eventCalendars: calendarIds } = await classifyCalendars(userId, await getBlockingCalendarIds(userId));
  const webhookUrl = getWebhookUrl();
  const results: CalendarConnectResult[] = [];

  // Sequential: a user has a handful of calendars, and it keeps Google quota use gentle.
  for (const calendarId of calendarIds) {
    try {
      results.push(await connectCalendar(userId, calendarId, webhookUrl, now));
    } catch (err) {
      console.error("Google calendar connect failed", { userId, calendarId, err });
      results.push({
        calendarId,
        synced: false,
        watch: "skipped",
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
  return results;
}

async function connectCalendar(
  userId: string,
  calendarId: string,
  webhookUrl: string | null,
  now: Date,
): Promise<CalendarConnectResult> {
  const state = await getSyncState(userId, calendarId);

  // 1. Initial sync. Afterwards, webhooks keep it current. Sync before watching
  //    so the first notification already has a token to sync from.
  let synced = false;
  if (!state?.syncToken) {
    await syncCalendar(userId, calendarId, now);
    synced = true;
  }

  // 2. Watch channel.
  if (!webhookUrl) return { calendarId, synced, watch: "skipped" };

  const stillValid =
    state?.channelId &&
    state.channelToken &&
    state.resourceId &&
    state.channelExpiresAt &&
    state.channelExpiresAt.getTime() - now.getTime() > RENEW_BEFORE_MS;
  if (stillValid) return { calendarId, synced, watch: "kept" };

  const channel = await watchCalendar(userId, calendarId, webhookUrl);
  await db
    .update(googleSyncState)
    .set({
      channelId: channel.channelId,
      resourceId: channel.resourceId,
      channelToken: channel.channelToken,
      channelExpiresAt: channel.expiresAt,
    })
    .where(and(eq(googleSyncState.userId, userId), eq(googleSyncState.calendarId, calendarId)));

  // Save the new channel first, then stop the old one. Until it stops, the old
  // channel's notifications fail verification (its row is gone), which is harmless.
  if (state?.channelId && state.resourceId) {
    try {
      await stopChannel(userId, state.channelId, state.resourceId);
    } catch (err) {
      // Already expired or stopped. It will expire on its own either way.
      console.warn("Stopping old Google channel failed", { userId, calendarId, err });
    }
  }

  return { calendarId, synced, watch: "created" };
}

async function getSyncState(userId: string, calendarId: string) {
  const [state] = await db
    .select({
      syncToken: googleSyncState.syncToken,
      channelId: googleSyncState.channelId,
      resourceId: googleSyncState.resourceId,
      channelToken: googleSyncState.channelToken,
      channelExpiresAt: googleSyncState.channelExpiresAt,
    })
    .from(googleSyncState)
    .where(and(eq(googleSyncState.userId, userId), eq(googleSyncState.calendarId, calendarId)))
    .limit(1);
  return state;
}

/** Reads the user's blocking calendars, creating default settings (primary only) on first sign-in. */
async function getBlockingCalendarIds(userId: string): Promise<string[]> {
  await db.insert(userSettings).values({ userId }).onConflictDoNothing();
  const [settings] = await db
    .select({ blockingCalendarIds: userSettings.blockingCalendarIds })
    .from(userSettings)
    .where(eq(userSettings.userId, userId))
    .limit(1);
  return settings?.blockingCalendarIds ?? ["primary"];
}

/**
 * Google only delivers push notifications to public HTTPS URLs. Without one
 * (e.g. local dev with no tunnel), connect still syncs but skips watching.
 */
function getWebhookUrl(): string | null {
  const url = process.env.GOOGLE_WEBHOOK_URL;
  if (!url) {
    console.warn("GOOGLE_WEBHOOK_URL is not set; skipping Google push notifications");
    return null;
  }
  if (!url.startsWith("https://")) {
    console.warn("GOOGLE_WEBHOOK_URL must be HTTPS; skipping Google push notifications");
    return null;
  }
  return url;
}
