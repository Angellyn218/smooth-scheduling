import { describe, expect, it } from "vitest";
import { addDays, localDate, localDateTimeToUtc, startOfLocalDay } from "../time-zone";

const iso = (d: Date) => d.toISOString();

describe("localDate", () => {
  it("uses the user's zone, not UTC", () => {
    // 03:00 UTC on the 11th is still the evening of the 10th in Los Angeles.
    expect(localDate(new Date("2026-12-11T03:00:00Z"), "America/Los_Angeles")).toBe("2026-12-10");
    expect(localDate(new Date("2026-12-11T03:00:00Z"), "UTC")).toBe("2026-12-11");
    expect(localDate(new Date("2026-12-10T19:00:00Z"), "Asia/Kolkata")).toBe("2026-12-11");
  });
});

describe("addDays", () => {
  it("crosses month and year boundaries", () => {
    expect(addDays("2026-12-30", 3)).toBe("2027-01-02");
    expect(addDays("2028-02-28", 1)).toBe("2028-02-29");
    expect(addDays("2026-03-01", -1)).toBe("2026-02-28");
  });

  it("rejects malformed dates", () => {
    expect(() => addDays("12/10/2026", 1)).toThrow(RangeError);
  });
});

describe("startOfLocalDay", () => {
  it("returns local midnight in UTC", () => {
    expect(iso(startOfLocalDay("2026-12-10", "UTC"))).toBe("2026-12-10T00:00:00.000Z");
    expect(iso(startOfLocalDay("2026-12-10", "America/Los_Angeles"))).toBe("2026-12-10T08:00:00.000Z");
    expect(iso(startOfLocalDay("2026-07-10", "America/Los_Angeles"))).toBe("2026-07-10T07:00:00.000Z");
  });

  it("handles half-hour and 45-minute offsets", () => {
    expect(iso(startOfLocalDay("2026-12-10", "Asia/Kolkata"))).toBe("2026-12-09T18:30:00.000Z");
    expect(iso(startOfLocalDay("2026-12-10", "Pacific/Chatham"))).toBe("2026-12-09T10:15:00.000Z");
  });

  it("DST: US spring-forward day is 23 hours", () => {
    const start = startOfLocalDay("2026-03-08", "America/Los_Angeles");
    const next = startOfLocalDay("2026-03-09", "America/Los_Angeles");
    expect(iso(start)).toBe("2026-03-08T08:00:00.000Z");
    expect(next.getTime() - start.getTime()).toBe(23 * 3600_000);
  });

  it("DST: US fall-back day is 25 hours", () => {
    const start = startOfLocalDay("2026-11-01", "America/Los_Angeles");
    const next = startOfLocalDay("2026-11-02", "America/Los_Angeles");
    expect(iso(start)).toBe("2026-11-01T07:00:00.000Z");
    expect(next.getTime() - start.getTime()).toBe(25 * 3600_000);
  });

  it("DST: when midnight is skipped, returns the first instant that exists", () => {
    // Chile springs forward at 00:00 -> 01:00, so this day starts at 01:00 local (UTC-3).
    expect(iso(startOfLocalDay("2026-09-06", "America/Santiago"))).toBe("2026-09-06T04:00:00.000Z");
    expect(localDate(startOfLocalDay("2026-09-06", "America/Santiago"), "America/Santiago")).toBe("2026-09-06");
  });

  it("DST: when clocks fall back across midnight, returns the real start of the day", () => {
    // Chile falls back at 24:00 -> 23:00 on Apr 4, so Apr 5 starts once, at UTC-4.
    expect(iso(startOfLocalDay("2026-04-05", "America/Santiago"))).toBe("2026-04-05T04:00:00.000Z");
  });

  it("rejects unknown time zones", () => {
    expect(() => startOfLocalDay("2026-12-10", "Mars/Olympus_Mons")).toThrow(RangeError);
  });
});

describe("localDateTimeToUtc", () => {
  it("converts a local time to UTC", () => {
    expect(iso(localDateTimeToUtc("2026-12-10", "17:00", "America/Los_Angeles"))).toBe("2026-12-11T01:00:00.000Z");
    expect(iso(localDateTimeToUtc("2026-07-10", "17:00", "America/Los_Angeles"))).toBe("2026-07-11T00:00:00.000Z");
    expect(iso(localDateTimeToUtc("2026-12-10", "09:15", "Asia/Kolkata"))).toBe("2026-12-10T03:45:00.000Z");
  });

  it("DST: a time skipped by spring-forward lands just after the jump", () => {
    // 02:30 doesn't exist on Mar 8 in Los Angeles; 03:30 PDT is 10:30Z.
    expect(iso(localDateTimeToUtc("2026-03-08", "02:30", "America/Los_Angeles"))).toBe("2026-03-08T10:30:00.000Z");
  });

  it("DST: a time repeated by fall-back maps to the first one", () => {
    // 01:30 happens twice on Nov 1; the first is PDT (08:30Z).
    expect(iso(localDateTimeToUtc("2026-11-01", "01:30", "America/Los_Angeles"))).toBe("2026-11-01T08:30:00.000Z");
  });

  it("rejects malformed times", () => {
    expect(() => localDateTimeToUtc("2026-12-10", "25:00", "UTC")).toThrow(RangeError);
    expect(() => localDateTimeToUtc("2026-12-10", "5pm", "UTC")).toThrow(RangeError);
  });
});
