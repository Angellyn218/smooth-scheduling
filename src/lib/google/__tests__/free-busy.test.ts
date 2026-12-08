import { describe, expect, it } from "vitest";
import {
  FREE_BUSY_MAX_CALENDARS,
  chunkCalendarIds,
  isFreeBusyOnly,
  parseFreeBusyResponse,
} from "../free-busy";

describe("isFreeBusyOnly", () => {
  it("is true only for freeBusyReader calendars", () => {
    expect(isFreeBusyOnly({ accessRole: "freeBusyReader" })).toBe(true);
    for (const role of ["owner", "writer", "reader"]) {
      expect(isFreeBusyOnly({ accessRole: role })).toBe(false);
    }
  });
});

describe("chunkCalendarIds", () => {
  it("returns no chunks for no calendars", () => {
    expect(chunkCalendarIds([])).toEqual([]);
  });

  it("splits into groups of at most 50", () => {
    const ids = Array.from({ length: 120 }, (_, i) => `cal-${i}`);
    const chunks = chunkCalendarIds(ids);
    expect(chunks.map((c) => c.length)).toEqual([FREE_BUSY_MAX_CALENDARS, FREE_BUSY_MAX_CALENDARS, 20]);
    expect(chunks.flat()).toEqual(ids);
  });

  it("drops duplicate IDs", () => {
    expect(chunkCalendarIds(["a", "b", "a"])).toEqual([["a", "b"]]);
  });
});

describe("parseFreeBusyResponse", () => {
  it("converts busy intervals to sorted UTC dates", () => {
    const [result] = parseFreeBusyResponse(
      {
        calendars: {
          team: {
            busy: [
              { start: "2026-12-08T15:00:00Z", end: "2026-12-08T16:00:00Z" },
              { start: "2026-12-08T09:00:00-05:00", end: "2026-12-08T09:30:00-05:00" },
            ],
          },
        },
      },
      ["team"],
    );
    expect(result).toEqual({
      calendarId: "team",
      busy: [
        { start: new Date("2026-12-08T14:00:00Z"), end: new Date("2026-12-08T14:30:00Z") },
        { start: new Date("2026-12-08T15:00:00Z"), end: new Date("2026-12-08T16:00:00Z") },
      ],
      errors: [],
    });
  });

  it("keeps busy intervals that cross midnight", () => {
    const [result] = parseFreeBusyResponse(
      { calendars: { team: { busy: [{ start: "2026-12-08T23:00:00Z", end: "2026-12-09T01:00:00Z" }] } } },
      ["team"],
    );
    expect(result?.busy).toHaveLength(1);
  });

  it("drops malformed, empty and reversed intervals", () => {
    const [result] = parseFreeBusyResponse(
      {
        calendars: {
          team: {
            busy: [
              { start: "2026-12-08T10:00:00Z" },
              { start: "not a date", end: "2026-12-08T11:00:00Z" },
              { start: "2026-12-08T12:00:00Z", end: "2026-12-08T12:00:00Z" },
              { start: "2026-12-08T14:00:00Z", end: "2026-12-08T13:00:00Z" },
              { start: "2026-12-08T15:00:00Z", end: "2026-12-08T16:00:00Z" },
            ],
          },
        },
      },
      ["team"],
    );
    expect(result?.busy).toEqual([
      { start: new Date("2026-12-08T15:00:00Z"), end: new Date("2026-12-08T16:00:00Z") },
    ]);
  });

  it("reports Google's per-calendar errors instead of treating the calendar as free", () => {
    const [result] = parseFreeBusyResponse(
      { calendars: { gone: { busy: [], errors: [{ domain: "global", reason: "notFound" }] } } },
      ["gone"],
    );
    expect(result).toEqual({ calendarId: "gone", busy: [], errors: ["notFound"] });
  });

  it("flags a requested calendar missing from the response", () => {
    expect(parseFreeBusyResponse({ calendars: {} }, ["absent"])).toEqual([
      { calendarId: "absent", busy: [], errors: ["missing"] },
    ]);
    expect(parseFreeBusyResponse({}, ["absent"])[0]?.errors).toEqual(["missing"]);
  });

  it("returns entries in request order", () => {
    const result = parseFreeBusyResponse({ calendars: { b: { busy: [] }, a: { busy: [] } } }, ["a", "b"]);
    expect(result.map((r) => r.calendarId)).toEqual(["a", "b"]);
  });
});
