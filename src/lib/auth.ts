import { betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { nextCookies } from "better-auth/next-js";
import { after } from "next/server";
import { db } from "@/lib/db/client";

/**
 * Google scopes the app requests at sign-in.
 * - calendar.events: read/write events (needed to place task blocks)
 * - calendar.readonly: list the user's calendars (for blockingCalendarIds)
 * Request only what you use; every extra scope makes the consent screen scarier.
 */
export const GOOGLE_CALENDAR_SCOPES = [
  "https://www.googleapis.com/auth/calendar.events",
  "https://www.googleapis.com/auth/calendar.readonly",
];

export const auth = betterAuth({
  baseURL: process.env.BETTER_AUTH_URL,
  database: drizzleAdapter(db, { provider: "pg" }),
  account: {
    // Encrypt OAuth access/refresh tokens at rest.
    // (Check this option name against your installed Better Auth version.)
    encryptOAuthTokens: true,
  },
  socialProviders: {
    google: {
      clientId: process.env.GOOGLE_CLIENT_ID as string,
      clientSecret: process.env.GOOGLE_CLIENT_SECRET as string,
      scope: GOOGLE_CALENDAR_SCOPES,
      // Without these two, Google may not return a refresh token, and
      // background re-plans (webhooks, cron) would stop working after ~1 hour.
      accessType: "offline",
      prompt: "select_account consent",
    },
  },
  databaseHooks: {
    account: {
      // First Google sign-in, and every later one (Better Auth updates the
      // account with fresh tokens on each sign-in).
      create: { after: async (account, ctx) => connectAfterSignIn(account, ctx?.path) },
      update: { after: async (account, ctx) => connectAfterSignIn(account, ctx?.path) },
    },
  },
  // Must be last: lets server actions set auth cookies.
  plugins: [nextCookies()],
});

/**
 * Syncs and watches the user's calendars after a Google sign-in (US-25).
 *
 * Only reacts to the OAuth callback. Account updates also happen when an access
 * token is refreshed, and connecting there would loop back into a refresh.
 * Runs after the response so sign-in never waits on the Google API.
 */
function connectAfterSignIn(account: { providerId: string; userId: string }, path: string | undefined) {
  if (account.providerId !== "google" || !path?.startsWith("/callback")) return;

  const run = async () => {
    // Dynamic import avoids a load-time cycle (google-connect -> google client -> auth).
    const { connectGoogleCalendars } = await import("@/server/google-connect");
    await connectGoogleCalendars(account.userId);
  };
  const task = () => run().catch((err) => console.error("Google connect after sign-in failed", err));

  try {
    after(task);
  } catch {
    // Outside a Next.js request (e.g. a script): just run it.
    void task();
  }
}
