import type { calendar_v3 } from "googleapis";
import { describe, expect, it } from "vitest";
import { APP_MARKER_KEY } from "../normalize";
import {
  planFullSync,
  planIncrementalSync,
  toCalendarEventRow,
  type CalendarEventRow,
} from "../sync-plan";

const CAL = "primary";
const KEEP_AFTER = new Date("2026-12-01T12:00:00Z");

function timed(id: string, start: string, end: string, extra: Partial<calendar_v3.Schema$Event> = {}) {
  return {
    id,
    status: "confirmed",
    summary: id,
    updated: "2026-12-02T10:00:00Z",
    start: { dateTime: start },
    end: { dateTime: end },
    ...extra,
  } satisfies calendar_v3.Schema$Event;
}

function allDay(id: string, startDate: string, endDate: string) {
  return {
    id,
    status: "confirmed",
    updated: "2026-12-02T10:00:00Z",
    start: { date: startDate },
    end: { date: endDate },
  } satisfies calendar_v3.Schema$Event;
}

function row(e: calendar_v3.Schema$Event): CalendarEventRow {
  const r = toCalendarEventRow(e, CAL, KEEP_AFTER);
  if (!r) throw new Error("expected a row");
  return r;
}

function existing(...events: calendar_v3.Schema$Event[]) {
  return new Map(events.map((e) => [e.id!, row(e)]));
}

const meeting = timed("m1", "2026-12-03T15:00:00Z", "2026-12-03T16:00:00Z");

describe("toCalendarEventRow", () => {
  it("drops cancelled events", () => {
    expect(toCalendarEventRow({ id: "x", status: "cancelled" }, CAL, KEEP_AFTER)).toBeNull();
  });

  it("drops timed events that ended before the keep window", () => {
    const past = timed("p", "2026-11-30T09:00:00Z", "2026-11-30T10:00:00Z");
    expect(toCalendarEventRow(past, CAL, KEEP_AFTER)).toBeNull();
  });

  it("keeps an event that crosses midnight into the keep window", () => {
    const overnight = timed("o", "2026-12-01T10:00:00Z", "2026-12-02T02:00:00Z");
    expect(toCalendarEventRow(overnight, CAL, KEEP_AFTER)).not.toBeNull();
  });

  it("US-22: keeps all-day events (as plain dates) until their exclusive end date", () => {
    const today = toCalendarEventRow(allDay("a", "2026-12-02", "2026-12-03"), CAL, KEEP_AFTER);
    expect(today).toMatchObject({ isAllDay: true, startDate: "2026-12-02", endDate: "2026-12-03", start: null });
    expect(toCalendarEventRow(allDay("b", "2026-11-30", "2026-12-01"), CAL, KEEP_AFTER)).toBeNull();
  });

  it("US-24: marks events the app created", () => {
    const own = timed("t", "2026-12-03T09:00:00Z", "2026-12-03T10:00:00Z", {
      extendedProperties: { private: { [APP_MARKER_KEY]: "true" } },
    });
    expect(row(own).isAppManaged).toBe(true);
  });

  it("ignores unknown RSVP and status values instead of failing the insert", () => {
    const odd = timed("z", "2026-12-03T09:00:00Z", "2026-12-03T10:00:00Z", {
      status: "weird",
      attendees: [{ self: true, responseStatus: "maybe" }],
    });
    expect(row(odd)).toMatchObject({ status: "confirmed", responseStatus: null });
  });
});

describe("US-25: planIncrementalSync", () => {
  it("a new blocking meeting triggers a re-plan", () => {
    const plan = planIncrementalSync([meeting], new Map(), CAL, KEEP_AFTER);
    expect(plan.upserts.map((r) => r.googleEventId)).toEqual(["m1"]);
    expect(plan.availabilityChanged).toBe(true);
  });

  it("is idempotent: replaying the same change does not re-plan", () => {
    const plan = planIncrementalSync([meeting], existing(meeting), CAL, KEEP_AFTER);
    expect(plan.availabilityChanged).toBe(false);
  });

  it("a moved meeting triggers a re-plan", () => {
    const moved = timed("m1", "2026-12-03T17:00:00Z", "2026-12-03T18:00:00Z", { updated: "2026-12-02T11:00:00Z" });
    expect(planIncrementalSync([moved], existing(meeting), CAL, KEEP_AFTER).availabilityChanged).toBe(true);
  });

  it("a renamed meeting is saved but does not re-plan", () => {
    const renamed = { ...meeting, summary: "New name", updated: "2026-12-02T11:00:00Z" };
    const plan = planIncrementalSync([renamed], existing(meeting), CAL, KEEP_AFTER);
    expect(plan.upserts).toHaveLength(1);
    expect(plan.availabilityChanged).toBe(false);
  });

  it("a cancelled meeting is deleted and frees time", () => {
    const plan = planIncrementalSync([{ id: "m1", status: "cancelled" }], existing(meeting), CAL, KEEP_AFTER);
    expect(plan.deletes).toEqual(["m1"]);
    expect(plan.availabilityChanged).toBe(true);
  });

  it("a cancellation for an event we never stored is a no-op", () => {
    const plan = planIncrementalSync([{ id: "ghost", status: "cancelled" }], new Map(), CAL, KEEP_AFTER);
    expect(plan).toEqual({ upserts: [], deletes: [], availabilityChanged: false });
  });

  it("declining a meeting frees time", () => {
    const declined = { ...meeting, attendees: [{ self: true, responseStatus: "declined" }], updated: "2026-12-02T11:00:00Z" };
    expect(planIncrementalSync([declined], existing(meeting), CAL, KEEP_AFTER).availabilityChanged).toBe(true);
  });

  it("changes to the app's own task blocks do not re-plan (no feedback loop)", () => {
    const own = timed("t", "2026-12-03T09:00:00Z", "2026-12-03T10:00:00Z", {
      extendedProperties: { private: { [APP_MARKER_KEY]: "true" } },
    });
    expect(planIncrementalSync([own], new Map(), CAL, KEEP_AFTER).availabilityChanged).toBe(false);
  });

  it("changes to 'show as free' events do not re-plan", () => {
    const free = timed("f", "2026-12-03T09:00:00Z", "2026-12-03T10:00:00Z", { transparency: "transparent" });
    expect(planIncrementalSync([free], new Map(), CAL, KEEP_AFTER).availabilityChanged).toBe(false);
  });

  it("skips changes older than the stored row", () => {
    const stale = timed("m1", "2026-12-03T17:00:00Z", "2026-12-03T18:00:00Z", { updated: "2026-12-01T00:00:00Z" });
    expect(planIncrementalSync([stale], existing(meeting), CAL, KEEP_AFTER)).toEqual({
      upserts: [],
      deletes: [],
      availabilityChanged: false,
    });
  });

  it("uses the last entry when Google lists an event twice", () => {
    const plan = planIncrementalSync([meeting, { id: "m1", status: "cancelled" }], new Map(), CAL, KEEP_AFTER);
    expect(plan.upserts).toEqual([]);
  });

  it("deletes a stored event that has moved into the past", () => {
    const past = timed("m1", "2026-11-30T09:00:00Z", "2026-11-30T10:00:00Z", { updated: "2026-12-02T11:00:00Z" });
    const plan = planIncrementalSync([past], existing(meeting), CAL, KEEP_AFTER);
    expect(plan.deletes).toEqual(["m1"]);
  });
});

describe("planFullSync", () => {
  it("keeps live events and drops cancelled ones, including later cancellations", () => {
    const rows = planFullSync(
      [meeting, allDay("a", "2026-12-04", "2026-12-05"), { id: "m1", status: "cancelled" }, { id: "c", status: "cancelled" }],
      CAL,
      KEEP_AFTER,
    );
    expect(rows.map((r) => r.googleEventId)).toEqual(["a"]);
  });
});

