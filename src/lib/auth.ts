import { betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { nextCookies } from "better-auth/next-js";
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
  // Must be last: lets server actions set auth cookies.
  plugins: [nextCookies()],
});

