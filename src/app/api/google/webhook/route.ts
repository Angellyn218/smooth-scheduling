import { timingSafeEqual } from "node:crypto";
import { eq } from "drizzle-orm";
import { NextResponse, after, type NextRequest } from "next/server";
import { db } from "@/lib/db/client";
import { googleSyncState } from "@/lib/db/schema";
import { syncCalendar } from "@/lib/google/sync";
import { syncBlocksToGoogle } from "@/server/google-write-back";
import { replan } from "@/server/replan";

/**
 * Google Calendar push notifications (US-25).
 *
 * Google sends a POST with headers only (no useful body) whenever a watched
 * calendar changes. Respond 200 fast; do the real work after responding,
 * or Google will retry and you'll get duplicate notifications.
 *
 * Each channel has its own secret token (stored on its GoogleSyncState row),
 * which Google echoes back in X-Goog-Channel-Token.
 */
export async function POST(req: NextRequest) {
  const channelId = req.headers.get("x-goog-channel-id");
  const channelToken = req.headers.get("x-goog-channel-token");
  const resourceId = req.headers.get("x-goog-resource-id");
  const resourceState = req.headers.get("x-goog-resource-state"); // "sync" | "exists" | "not_exists"

  if (!channelId || !channelToken) {
    return new NextResponse(null, { status: 401 });
  }

  const [channel] = await db
    .select({
      userId: googleSyncState.userId,
      calendarId: googleSyncState.calendarId,
      channelToken: googleSyncState.channelToken,
      resourceId: googleSyncState.resourceId,
    })
    .from(googleSyncState)
    .where(eq(googleSyncState.channelId, channelId))
    .limit(1);

  // Unknown channel, wrong token, or mismatched resource: not one of ours.
  // Same response for each case so callers can't probe which channel IDs exist.
  if (
    !channel?.channelToken ||
    !tokensMatch(channelToken, channel.channelToken) ||
    (channel.resourceId && channel.resourceId !== resourceId)
  ) {
    return new NextResponse(null, { status: 401 });
  }

  // "sync" is Google's handshake when a channel is first created. Nothing changed yet.
  if (resourceState === "sync") {
    return new NextResponse(null, { status: 200 });
  }

  const { userId, calendarId } = channel;
  after(async () => {
    try {
      // Idempotent: a duplicate notification finds no new changes past the sync token.
      const result = await syncCalendar(userId, calendarId);
      if (result.availabilityChanged) {
        // A burst of notifications runs these one after another (per-user lock),
        // and a re-plan with nothing new is a no-op.
        const plan = await replan(userId, "google_webhook");
        await syncBlocksToGoogle(userId, { deletedGoogleEventIds: plan.deletedGoogleEventIds });
      }
    } catch (err) {
      // Already answered 200, so Google won't retry. The next notification
      // (or the daily cron) picks up from the last saved sync token.
      console.error("Google calendar sync or re-plan failed", { userId, calendarId, err });
    }
  });

  return new NextResponse(null, { status: 200 });
}

/** Constant-time string comparison, so response timing doesn't leak the token. */
function tokensMatch(received: string, expected: string): boolean {
  const a = Buffer.from(received);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}
