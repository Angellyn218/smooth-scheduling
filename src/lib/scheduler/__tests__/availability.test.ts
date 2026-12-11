import { describe, expect, it } from "vitest";
import { computeFreeSlots, mergeIntervals, planningWindow } from "../availability";
import type { AvailabilityInput, BusyBlock, Interval } from "../types";

const LA = "America/Los_Angeles";
// Thursday Dec 10 2026, 09:00 in Los Angeles (UTC-8).
const NOW = new Date("2026-12-10T17:00:00Z");
// Today + 6 days ends at local midnight starting Dec 17.
const WINDOW_END = "2026-12-17T08:00:00.000Z";

const timed = (start: string, end: string): BusyBlock => ({ kind: "timed", start: new Date(start), end: new Date(end) });
const allDay = (startDate: string, endDate: string): BusyBlock => ({ kind: "allDay", startDate, endDate });

function slots(busy: BusyBlock[], overrides: Partial<AvailabilityInput> = {}): [string, string][] {
  return computeFreeSlots({ now: NOW, timeZone: LA, windowDays: 7, bufferMinutes: 15, busy, ...overrides }).map(
    (s) => [s.start.toISOString(), s.end.toISOString()],
  );
}

describe("planningWindow", () => {
  it("US-28: runs from now to the end of the 7th local day", () => {
    const w = planningWindow(NOW, LA, 7);
    expect(w.start.toISOString()).toBe("2026-12-10T17:00:00.000Z");
    expect(w.end.toISOString()).toBe(WINDOW_END);
  });

  it("US-28: uses local days, so a window spanning fall-back is one hour longer", () => {
    // Fri Oct 30 2026, 12:00 PDT. US clocks fall back on Sun Nov 1.
    const w = planningWindow(new Date("2026-10-30T19:00:00Z"), LA, 7);
    expect(w.end.toISOString()).toBe("2026-11-06T08:00:00.000Z"); // midnight PST
  });

  it("US-28: uses local days, so a window spanning spring-forward is one hour shorter", () => {
    // Fri Mar 6 2026, 12:00 PST. US clocks spring forward on Sun Mar 8.
    const w = planningWindow(new Date("2026-03-06T20:00:00Z"), LA, 7);
    expect(w.end.toISOString()).toBe("2026-03-13T07:00:00.000Z"); // midnight PDT
  });

  it("uses the user's date when it differs from the UTC date", () => {
    // 19:00 Dec 10 in LA is already Dec 11 in UTC; the window still ends Dec 17 local.
    const w = planningWindow(new Date("2026-12-11T03:00:00Z"), LA, 7);
    expect(w.end.toISOString()).toBe(WINDOW_END);
  });

  it("rounds a mid-minute now up to the next whole minute", () => {
    expect(planningWindow(new Date("2026-12-10T17:00:30.500Z"), LA, 7).start.toISOString()).toBe(
      "2026-12-10T17:01:00.000Z",
    );
  });

  it("rejects a window that isn't a positive whole number of days", () => {
    expect(() => planningWindow(NOW, LA, 0)).toThrow(RangeError);
    expect(() => planningWindow(NOW, LA, 1.5)).toThrow(RangeError);
  });
});

describe("mergeIntervals", () => {
  const iv = (s: string, e: string): Interval => ({ start: new Date(s), end: new Date(e) });

  it("merges overlapping and touching intervals, in any input order", () => {
    const merged = mergeIntervals([
      iv("2026-12-10T12:00:00Z", "2026-12-10T13:00:00Z"),
      iv("2026-12-10T10:00:00Z", "2026-12-10T11:00:00Z"),
      iv("2026-12-10T10:30:00Z", "2026-12-10T12:00:00Z"),
      iv("2026-12-10T15:00:00Z", "2026-12-10T16:00:00Z"),
    ]);
    expect(merged.map((m) => [m.start.toISOString(), m.end.toISOString()])).toEqual([
      ["2026-12-10T10:00:00.000Z", "2026-12-10T13:00:00.000Z"],
      ["2026-12-10T15:00:00.000Z", "2026-12-10T16:00:00.000Z"],
    ]);
  });

  it("keeps an interval nested inside another from shrinking it", () => {
    const merged = mergeIntervals([
      iv("2026-12-10T10:00:00Z", "2026-12-10T14:00:00Z"),
      iv("2026-12-10T11:00:00Z", "2026-12-10T12:00:00Z"),
    ]);
    expect(merged).toHaveLength(1);
    expect(merged[0]?.end.toISOString()).toBe("2026-12-10T14:00:00.000Z");
  });

  it("does not mutate its input", () => {
    const a = iv("2026-12-10T10:00:00Z", "2026-12-10T11:00:00Z");
    const b = iv("2026-12-10T10:30:00Z", "2026-12-10T12:00:00Z");
    mergeIntervals([b, a]);
    expect(a.end.toISOString()).toBe("2026-12-10T11:00:00.000Z");
  });
});

describe("computeFreeSlots", () => {
  it("US-27: with no events, the whole window is free", () => {
    expect(slots([])).toEqual([["2026-12-10T17:00:00.000Z", WINDOW_END]]);
  });

  it("US-06/US-07: keeps a 15-minute buffer before and after an event", () => {
    expect(slots([timed("2026-12-10T19:00:00Z", "2026-12-10T20:00:00Z")])).toEqual([
      ["2026-12-10T17:00:00.000Z", "2026-12-10T18:45:00.000Z"],
      ["2026-12-10T20:15:00.000Z", WINDOW_END],
    ]);
  });

  it("supports a zero buffer", () => {
    expect(slots([timed("2026-12-10T19:00:00Z", "2026-12-10T20:00:00Z")], { bufferMinutes: 0 })).toEqual([
      ["2026-12-10T17:00:00.000Z", "2026-12-10T19:00:00.000Z"],
      ["2026-12-10T20:00:00.000Z", WINDOW_END],
    ]);
  });

  it("merges overlapping events into one busy span", () => {
    expect(
      slots([
        timed("2026-12-10T19:00:00Z", "2026-12-10T20:30:00Z"),
        timed("2026-12-10T20:00:00Z", "2026-12-10T21:00:00Z"),
        timed("2026-12-10T19:15:00Z", "2026-12-10T19:45:00Z"),
      ]),
    ).toEqual([
      ["2026-12-10T17:00:00.000Z", "2026-12-10T18:45:00.000Z"],
      ["2026-12-10T21:15:00.000Z", WINDOW_END],
    ]);
  });

  it("leaves no slot between events less than two buffers apart", () => {
    // 15 minutes apart: the 15-minute buffers overlap.
    expect(
      slots([timed("2026-12-10T19:00:00Z", "2026-12-10T20:00:00Z"), timed("2026-12-10T20:15:00Z", "2026-12-10T21:00:00Z")]),
    ).toEqual([
      ["2026-12-10T17:00:00.000Z", "2026-12-10T18:45:00.000Z"],
      ["2026-12-10T21:15:00.000Z", WINDOW_END],
    ]);
  });

  it("never returns a zero-length slot when buffers exactly touch", () => {
    const out = slots([timed("2026-12-10T19:00:00Z", "2026-12-10T20:00:00Z"), timed("2026-12-10T20:30:00Z", "2026-12-10T21:00:00Z")]);
    expect(out).toHaveLength(2);
    for (const [s, e] of out) expect(e > s).toBe(true);
  });

  it("returns a short slot when the gap is just over two buffers", () => {
    expect(
      slots([timed("2026-12-10T19:00:00Z", "2026-12-10T20:00:00Z"), timed("2026-12-10T20:31:00Z", "2026-12-10T21:00:00Z")]),
    ).toContainEqual(["2026-12-10T20:15:00.000Z", "2026-12-10T20:16:00.000Z"]);
  });

  it("handles an event that crosses midnight", () => {
    // 23:00 Fri -> 01:00 Sat, Los Angeles time.
    expect(slots([timed("2026-12-12T07:00:00Z", "2026-12-12T09:00:00Z")])).toEqual([
      ["2026-12-10T17:00:00.000Z", "2026-12-12T06:45:00.000Z"],
      ["2026-12-12T09:15:00.000Z", WINDOW_END],
    ]);
  });

  it("starts after an event already in progress", () => {
    expect(slots([timed("2026-12-10T16:30:00Z", "2026-12-10T17:30:00Z")])).toEqual([
      ["2026-12-10T17:45:00.000Z", WINDOW_END],
    ]);
  });

  it("starts after the buffer of an event that just ended", () => {
    expect(slots([timed("2026-12-10T16:00:00Z", "2026-12-10T16:55:00Z")])).toEqual([
      ["2026-12-10T17:10:00.000Z", WINDOW_END],
    ]);
  });

  it("ignores events entirely before now or after the window", () => {
    expect(
      slots([timed("2026-12-09T10:00:00Z", "2026-12-09T11:00:00Z"), timed("2026-12-20T10:00:00Z", "2026-12-20T11:00:00Z")]),
    ).toEqual([["2026-12-10T17:00:00.000Z", WINDOW_END]]);
  });

  it("clips the last slot at an event straddling the window end", () => {
    expect(slots([timed("2026-12-17T07:00:00Z", "2026-12-17T10:00:00Z")])).toEqual([
      ["2026-12-10T17:00:00.000Z", "2026-12-17T06:45:00.000Z"],
    ]);
  });

  it("ignores zero-length and reversed events", () => {
    expect(
      slots([timed("2026-12-10T19:00:00Z", "2026-12-10T19:00:00Z"), timed("2026-12-10T21:00:00Z", "2026-12-10T20:00:00Z")]),
    ).toEqual([["2026-12-10T17:00:00.000Z", WINDOW_END]]);
  });

  it("returns nothing when the whole window is busy", () => {
    expect(slots([allDay("2026-12-01", "2026-12-31")])).toEqual([]);
  });

  it("accepts events in any order", () => {
    const a = timed("2026-12-11T19:00:00Z", "2026-12-11T20:00:00Z");
    const b = timed("2026-12-10T19:00:00Z", "2026-12-10T20:00:00Z");
    expect(slots([a, b])).toEqual(slots([b, a]));
  });

  it("does not mutate its input", () => {
    const busy = [timed("2026-12-10T19:00:00Z", "2026-12-10T20:00:00Z")];
    const before = JSON.stringify(busy);
    slots(busy);
    expect(JSON.stringify(busy)).toBe(before);
  });

  it("rejects a negative or fractional buffer", () => {
    expect(() => slots([], { bufferMinutes: -1 })).toThrow(RangeError);
    expect(() => slots([], { bufferMinutes: 2.5 })).toThrow(RangeError);
  });

  describe("all-day events", () => {
    it("US-22: block the entire local day, with no buffer", () => {
      // Sat Dec 12 in Los Angeles = 08:00Z Dec 12 to 08:00Z Dec 13.
      expect(slots([allDay("2026-12-12", "2026-12-13")])).toEqual([
        ["2026-12-10T17:00:00.000Z", "2026-12-12T08:00:00.000Z"],
        ["2026-12-13T08:00:00.000Z", WINDOW_END],
      ]);
    });

    it("US-22: use the user's zone for the day boundaries", () => {
      expect(slots([allDay("2026-12-12", "2026-12-13")], { timeZone: "Asia/Kolkata", now: new Date("2026-12-10T04:30:00Z") })).toEqual([
        ["2026-12-10T04:30:00.000Z", "2026-12-11T18:30:00.000Z"],
        ["2026-12-12T18:30:00.000Z", "2026-12-16T18:30:00.000Z"],
      ]);
    });

    it("US-22: a multi-day event blocks every day it covers", () => {
      expect(slots([allDay("2026-12-12", "2026-12-15")])).toEqual([
        ["2026-12-10T17:00:00.000Z", "2026-12-12T08:00:00.000Z"],
        ["2026-12-15T08:00:00.000Z", WINDOW_END],
      ]);
    });

    it("US-22: today's all-day event blocks the rest of today", () => {
      expect(slots([allDay("2026-12-10", "2026-12-11")])).toEqual([["2026-12-11T08:00:00.000Z", WINDOW_END]]);
    });

    it("US-22: an all-day event that started before the window still blocks", () => {
      expect(slots([allDay("2026-12-01", "2026-12-12")])).toEqual([["2026-12-12T08:00:00.000Z", WINDOW_END]]);
    });

    it("US-22: a timed event's buffer still applies next to an all-day event", () => {
      // 00:05 Sun local, just after Saturday's all-day event.
      expect(slots([allDay("2026-12-12", "2026-12-13"), timed("2026-12-13T08:05:00Z", "2026-12-13T09:00:00Z")])).toEqual([
        ["2026-12-10T17:00:00.000Z", "2026-12-12T08:00:00.000Z"],
        ["2026-12-13T09:15:00.000Z", WINDOW_END],
      ]);
    });

    it("US-22/DST: on the fall-back day, blocks all 25 hours", () => {
      const out = slots([allDay("2026-11-01", "2026-11-02")], { now: new Date("2026-10-30T19:00:00Z") });
      expect(out).toEqual([
        ["2026-10-30T19:00:00.000Z", "2026-11-01T07:00:00.000Z"],
        ["2026-11-02T08:00:00.000Z", "2026-11-06T08:00:00.000Z"],
      ]);
    });

    it("US-22/DST: on the spring-forward day, blocks all 23 hours", () => {
      const out = slots([allDay("2026-03-08", "2026-03-09")], { now: new Date("2026-03-06T20:00:00Z") });
      expect(out).toEqual([
        ["2026-03-06T20:00:00.000Z", "2026-03-08T08:00:00.000Z"],
        ["2026-03-09T07:00:00.000Z", "2026-03-13T07:00:00.000Z"],
      ]);
    });

    it("ignores an all-day event with no days", () => {
      expect(slots([allDay("2026-12-12", "2026-12-12")])).toEqual([["2026-12-10T17:00:00.000Z", WINDOW_END]]);
    });
  });

  it("DST: a timed event during the repeated fall-back hour is placed by its UTC time", () => {
    // 01:30 PDT and 01:30 PST are an hour apart on Nov 1; the second one is 09:30Z.
    const out = slots([timed("2026-11-01T09:30:00Z", "2026-11-01T10:00:00Z")], { now: new Date("2026-10-30T19:00:00Z") });
    expect(out).toEqual([
      ["2026-10-30T19:00:00.000Z", "2026-11-01T09:15:00.000Z"],
      ["2026-11-01T10:15:00.000Z", "2026-11-06T08:00:00.000Z"],
    ]);
  });
});
