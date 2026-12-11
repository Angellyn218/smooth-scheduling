import { timingSafeEqual } from "node:crypto";
import { eq } from "drizzle-orm";
import { NextResponse, type NextRequest } from "next/server";
import { db } from "@/lib/db/client";
import { account, googleSyncState } from "@/lib/db/schema";
import { syncCalendar } from "@/lib/google/sync";
import { connectGoogleCalendars } from "@/server/google-connect";
import { syncBlocksToGoogle } from "@/server/google-write-back";
import { replan } from "@/server/replan";

/** Room for several users' Google calls (seconds). */
export const maxDuration = 60;

/**
 * Daily maintenance, called by Vercel Cron (see vercel.json).
 *
 * For every user with a linked Google account:
 * 1. Renew watch channels that expire within 48h, and set up any calendar that
 *    was never connected (connectGoogleCalendars is idempotent).
 * 2. Run an incremental sync for each calendar as a safety net, in case a push
 *    notification was lost.
 * 3. Re-plan, even if nothing changed: `now` moved, so the 7-day window did
 *    too, and unfinished tasks from yesterday roll forward.
 * 4. Write changes to Google, retrying anything that failed earlier.
 *
 * Vercel sends `Authorization: Bearer <CRON_SECRET>`. Errors are isolated per user.
 */
export async function GET(req: NextRequest) {
  if (!isAuthorized(req.headers.get("authorization"))) {
    return new NextResponse(null, { status: 401 });
  }

  const now = new Date();
  const users = await db
    .selectDistinct({ userId: account.userId })
    .from(account)
    .where(eq(account.providerId, "google"));

  const summary = {
    users: users.length,
    channelsCreated: 0,
    calendarsSynced: 0,
    availabilityChanged: 0,
    replanned: 0,
    googleWrites: 0,
    errors: 0,
  };

  for (const { userId } of users) {
    try {
      const connected = await connectGoogleCalendars(userId, now);
      summary.channelsCreated += connected.filter((c) => c.watch === "created").length;
      summary.errors += connected.filter((c) => c.error).length;

      const calendars = await db
        .select({ calendarId: googleSyncState.calendarId })
        .from(googleSyncState)
        .where(eq(googleSyncState.userId, userId));

      for (const { calendarId } of calendars) {
        try {
          const result = await syncCalendar(userId, calendarId, now);
          summary.calendarsSynced++;
          if (result.availabilityChanged) summary.availabilityChanged++;
        } catch (err) {
          summary.errors++;
          console.error("Cron sync failed", { userId, calendarId, err });
        }
      }

      const plan = await replan(userId, "cron", now);
      summary.replanned++;
      const written = await syncBlocksToGoogle(userId, { deletedGoogleEventIds: plan.deletedGoogleEventIds }, now);
      summary.googleWrites += written.created + written.updated + written.deleted;
      summary.errors += written.errors;
    } catch (err) {
      summary.errors++;
      console.error("Cron maintenance failed", { userId, err });
    }
  }

  return NextResponse.json(summary);
}

function isAuthorized(header: string | null): boolean {
  const secret = process.env.CRON_SECRET;
  if (!secret) {
    console.error("CRON_SECRET is not set; refusing cron request");
    return false;
  }
  if (!header) return false;
  const a = Buffer.from(header);
  const b = Buffer.from(`Bearer ${secret}`);
  return a.length === b.length && timingSafeEqual(a, b);
}
