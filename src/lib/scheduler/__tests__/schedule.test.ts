import { describe, expect, it } from "vitest";
import { schedule } from "../schedule";
import type { BusyBlock, Placement, PreviousPlacement, ScheduleInput, ScheduleResult, SchedulerTask } from "../types";

// Monday Dec 14 2026, 09:00 UTC. With a 1-day window, the plan runs 09:00 -> midnight.
const NOW = new Date("2026-12-14T09:00:00Z");
const at = (hhmm: string, day = 14) => new Date(`2026-12-${day}T${hhmm}:00Z`);
const event = (start: string, end: string): BusyBlock => ({ kind: "timed", start: at(start), end: at(end) });

function task(id: string, overrides: Partial<SchedulerTask> = {}): SchedulerTask {
  return {
    id,
    title: id,
    remainingMinutes: 60,
    priority: 3,
    deadline: null,
    splittable: true,
    sortOrder: 0,
    locked: null,
    ...overrides,
  };
}

function prev(taskId: string, start: string, end: string, partIndex = 1, partCount = 1): PreviousPlacement {
  return { taskId, title: taskId, start: at(start), end: at(end), partIndex, partCount };
}

function run(tasks: SchedulerTask[], overrides: Partial<ScheduleInput> = {}): ScheduleResult {
  return schedule({
    now: NOW,
    timeZone: "UTC",
    windowDays: 1,
    bufferMinutes: 15,
    minChunkMinutes: 15,
    events: [],
    previous: [],
    tasks,
    ...overrides,
  });
}

const hm = (d: Date) => d.toISOString().slice(11, 16);
const fmt = (p: Placement) => `${p.taskId} ${hm(p.start)}-${hm(p.end)} ${p.partIndex}/${p.partCount}`;
const placed = (r: ScheduleResult) => r.placements.map(fmt);
const minutes = (p: Placement) => (p.end.getTime() - p.start.getTime()) / 60_000;

/** Feeds a result back in as the current plan. */
const asPrevious = (r: ScheduleResult, tasks: SchedulerTask[]): PreviousPlacement[] =>
  r.placements.map((p) => ({ ...p, title: tasks.find((t) => t.id === p.taskId)?.title ?? p.taskId }));

describe("schedule: placement", () => {
  it("US-02/US-03: places a task at the earliest free time", () => {
    expect(placed(run([task("a")]))).toEqual(["a 09:00-10:00 1/1"]);
  });

  it("US-07: keeps a buffer between scheduled tasks", () => {
    expect(placed(run([task("a", { priority: 1 }), task("b", { priority: 2 })]))).toEqual([
      "a 09:00-10:00 1/1",
      "b 10:15-11:15 1/1",
    ]);
  });

  it("US-01/US-06: works around events and their buffers without moving them", () => {
    // 09:00-09:15 is free but too short for 30 minutes; next room is after 10:30 + 15.
    expect(placed(run([task("a", { remainingMinutes: 30 })], { events: [event("09:30", "10:30")] }))).toEqual([
      "a 10:45-11:15 1/1",
    ]);
  });

  it("US-22: an all-day event pushes tasks to the next day", () => {
    const r = run([task("a")], { windowDays: 2, events: [{ kind: "allDay", startDate: "2026-12-14", endDate: "2026-12-15" }] });
    expect(r.placements[0]?.start.toISOString()).toBe("2026-12-15T00:00:00.000Z");
  });

  it("places nothing and flags nothing for a task with no minutes left", () => {
    const r = run([task("a", { remainingMinutes: 0 })]);
    expect(r.placements).toEqual([]);
    expect(r.flagged).toEqual([]);
  });
});

describe("schedule: quarter-hour starts", () => {
  it("starts a task at the next quarter hour after now", () => {
    expect(placed(run([task("a")], { now: new Date("2026-12-14T09:07:00Z") }))).toEqual(["a 09:15-10:15 1/1"]);
  });

  it("starts a task at the next quarter hour after an event's buffer", () => {
    // The meeting ends 10:32; with the buffer the earliest is 10:47, rounded to 11:00.
    expect(placed(run([task("a", { remainingMinutes: 30 })], { events: [event("09:00", "10:32")] }))).toEqual([
      "a 11:00-11:30 1/1",
    ]);
  });

  it("starts every split chunk on a quarter hour", () => {
    const events = [event("09:50", "10:02"), event("11:13", "23:59")];
    // Free 09:00-09:35 and 10:17-10:58; the second rounds to 10:30.
    const r = run([task("a", { remainingMinutes: 60 })], { events });
    expect(placed(r)).toEqual(["a 09:00-09:35 1/2", "a 10:30-10:55 2/2"]);
    for (const p of r.placements) expect(p.start.getUTCMinutes() % 15).toBe(0);
  });

  it("uses quarter hours on the user's own clock, including half-hour and 45-minute zones", () => {
    for (const timeZone of ["Asia/Kolkata", "Asia/Kathmandu", "Pacific/Chatham"]) {
      const r = run([task("a")], { timeZone, now: new Date("2026-12-14T09:07:00Z") });
      const local = new Intl.DateTimeFormat("en-US", { timeZone, minute: "2-digit" }).format(r.placements[0]!.start);
      expect(Number(local) % 15, timeZone).toBe(0);
    }
  });

  it("keeps locked tasks and blocks in progress at their exact times", () => {
    const locked = task("fixed", { locked: { start: at("12:07"), end: at("12:52") } });
    const r = run([locked, task("a", { remainingMinutes: 60 })], {
      now: new Date("2026-12-14T09:07:00Z"),
      previous: [prev("a", "08:32", "09:32")],
    });
    expect(placed(r)).toEqual(["a 08:32-09:32 1/2", "a 10:00-10:35 2/2", "fixed 12:07-12:52 1/1"]);
  });
});

describe("schedule: priority", () => {
  it("US-12: places the higher-priority task first", () => {
    expect(placed(run([task("low", { priority: 3 }), task("high", { priority: 1 })]))).toEqual([
      "high 09:00-10:00 1/1",
      "low 10:15-11:15 1/1",
    ]);
  });

  it("US-13: an urgent task goes ahead of a score-2 task", () => {
    const urgent = task("urgent", { priority: 5, deadline: at("14:00") });
    expect(placed(run([task("normal", { priority: 2 }), urgent]))).toEqual([
      "urgent 09:00-10:00 1/1",
      "normal 10:15-11:15 1/1",
    ]);
  });

  it("US-13: an urgent task goes ahead of a score-1 task, which moves later", () => {
    const urgent = task("urgent", { priority: 4, deadline: at("14:00") });
    const r = run([task("top", { priority: 1, remainingMinutes: 180 }), urgent], {
      previous: [prev("top", "09:00", "12:00")],
    });
    expect(placed(r)).toEqual(["urgent 09:00-10:00 1/1", "top 10:15-13:15 1/1"]);
  });

  it("US-13: an urgent task finishes at least an hour before its deadline when it can", () => {
    const urgent = task("urgent", { remainingMinutes: 90, deadline: at("13:00") });
    const r = run([urgent], { events: [event("09:00", "10:00")] });
    expect(placed(r)).toEqual(["urgent 10:15-11:45 1/1"]);
  });

  it("US-13: an urgent task splits rather than lose its hour of margin", () => {
    // Free 09:00-10:30, then from 11:15. In one piece it would end at 12:55, five minutes
    // before the 13:00 deadline; split, it's done by 11:30.
    const urgent = task("urgent", { remainingMinutes: 100, deadline: at("13:00") });
    const r = run([urgent], { events: [event("10:45", "11:00")] });
    expect(placed(r)).toEqual(["urgent 09:00-10:25 1/2", "urgent 11:15-11:30 2/2"]);
  });

  it("US-13: falls back to the real deadline when the hour of margin doesn't fit", () => {
    // Due 10:30: finishing by 09:30 is impossible for 60 minutes, so it uses the deadline itself.
    const urgent = task("urgent", { deadline: at("10:30") });
    expect(placed(run([urgent]))).toEqual(["urgent 09:00-10:00 1/1"]);
  });

  it("US-13: flags an urgent task only when even the real deadline can't be met", () => {
    const urgent = task("urgent", { remainingMinutes: 120, deadline: at("10:30") });
    expect(run([urgent]).flagged).toEqual([{ taskId: "urgent", title: "urgent", reason: "deadline_unreachable" }]);
  });

  it("US-14: equal scores go to the earlier deadline", () => {
    const r = run([
      task("none", { priority: 3 }),
      task("later", { priority: 3, deadline: at("23:00", 17) }),
      task("sooner", { priority: 3, deadline: at("23:00", 16) }),
    ]);
    expect(r.placements.map((p) => p.taskId)).toEqual(["sooner", "later", "none"]);
  });

  it("US-15: a high-priority task bumps two low-priority ones later", () => {
    const tasks = [task("low1", { priority: 4 }), task("low2", { priority: 5 }), task("high", { priority: 1 })];
    const r = run(tasks, { previous: [prev("low1", "09:00", "10:00"), prev("low2", "10:15", "11:15")] });

    expect(placed(r)).toEqual(["high 09:00-10:00 1/1", "low1 10:15-11:15 1/1", "low2 11:30-12:30 1/1"]);
    expect(r.moved.map((m) => `${m.taskId} ${m.from ? hm(m.from.start) : "-"} -> ${m.to ? hm(m.to.start) : "-"}`)).toEqual([
      "high - -> 09:00",
      "low1 09:00 -> 10:15",
      "low2 10:15 -> 11:30",
    ]);
  });

  it("US-15/US-26: never bumps a locked task", () => {
    const locked = task("fixed", { priority: 5, locked: { start: at("09:00"), end: at("10:00") } });
    expect(placed(run([locked, task("high", { priority: 1 })]))).toEqual([
      "fixed 09:00-10:00 1/1",
      "high 10:15-11:15 1/1",
    ]);
  });

  it("US-26: keeps a locked task exactly where it was dragged", () => {
    const locked = task("fixed", { locked: { start: at("09:30"), end: at("09:50") } });
    expect(placed(run([locked], { events: [event("09:00", "10:00")] }))).toEqual(["fixed 09:30-09:50 1/1"]);
  });
});

describe("schedule: splitting", () => {
  // Free gaps after buffers: 09:00-09:45 (45 min) and 11:15-12:15 (60 min); the rest of the day is busy.
  const gappy = [event("10:00", "11:00"), event("12:30", "23:59")];

  it("US-08/US-09: splits across gaps and labels the parts", () => {
    expect(placed(run([task("a", { remainingMinutes: 90 })], { events: gappy }))).toEqual([
      "a 09:00-09:45 1/2",
      "a 11:15-12:00 2/2",
    ]);
  });

  it("US-10: never creates chunks under 15 minutes", () => {
    // No buffer here, to get gaps of 10, 20, 12 and 25 minutes.
    const events = [event("09:10", "09:30"), event("09:50", "10:00"), event("10:12", "10:30"), event("10:55", "23:59")];
    const r = run([task("a", { remainingMinutes: 40 })], { events, bufferMinutes: 0 });
    expect(placed(r)).toEqual(["a 09:30-09:50 1/2", "a 10:30-10:50 2/2"]);
    for (const p of r.placements) expect(minutes(p)).toBeGreaterThanOrEqual(15);
  });

  it("flags an unsplittable task when no single gap is long enough", () => {
    const r = run([task("exam", { remainingMinutes: 90, splittable: false })], { events: gappy });
    expect(r.placements).toEqual([]);
    expect(r.flagged).toEqual([{ taskId: "exam", title: "exam", reason: "no_gap_for_unsplittable" }]);
  });
});

describe("schedule: flagging (US-11, US-16)", () => {
  it("US-11: flags a task that can't finish before its deadline, with no partial placement", () => {
    const r = run([task("a", { remainingMinutes: 90, deadline: at("10:00") })]);
    expect(r.placements).toEqual([]);
    expect(r.flagged).toEqual([{ taskId: "a", title: "a", reason: "deadline_unreachable" }]);
  });

  it("US-11: a task may end exactly at its deadline", () => {
    const r = run([task("a", { deadline: at("12:00") })], { events: [event("09:00", "10:45")] });
    expect(placed(r)).toEqual(["a 11:00-12:00 1/1"]);
  });

  it("US-11: never places any part after the deadline", () => {
    const r = run([task("a", { remainingMinutes: 90, deadline: at("12:00") })], {
      events: [event("09:30", "10:00"), event("11:00", "11:15")],
    });
    for (const p of r.placements) expect(p.end.getTime()).toBeLessThanOrEqual(at("12:00").getTime());
  });

  it("flags a task whose deadline has already passed", () => {
    expect(run([task("a", { deadline: at("08:00") })]).flagged).toEqual([
      { taskId: "a", title: "a", reason: "deadline_unreachable" },
    ]);
  });

  it("flags a task too long for the planning window", () => {
    expect(run([task("a", { remainingMinutes: 16 * 60 })]).flagged).toEqual([
      { taskId: "a", title: "a", reason: "outside_planning_window" },
    ]);
  });

  it("US-16: never silently drops a task", () => {
    const tasks = Array.from({ length: 12 }, (_, i) =>
      task(`t${i}`, {
        priority: (i % 5) + 1,
        remainingMinutes: 45 + i * 20,
        deadline: i % 3 === 0 ? at(`${String(10 + i).padStart(2, "0")}:00`) : null,
        splittable: i % 4 !== 0,
      }),
    );
    const r = run(tasks, { events: [event("10:00", "11:00"), event("13:00", "14:30"), event("17:00", "17:20")] });
    const flaggedIds = new Set(r.flagged.map((f) => f.taskId));
    for (const t of tasks) {
      const total = r.placements.filter((p) => p.taskId === t.id).reduce((sum, p) => sum + minutes(p), 0);
      if (flaggedIds.has(t.id)) expect(total).toBe(0);
      else expect(total).toBe(t.remainingMinutes);
    }
    expect(flaggedIds.size).toBeGreaterThan(0);
  });
});

describe("schedule: re-planning", () => {
  it("US-18: reports nothing moved when the plan doesn't change", () => {
    const tasks = [task("a", { priority: 1 }), task("b", { priority: 2, remainingMinutes: 90 })];
    const first = run(tasks, { events: [event("10:00", "11:00")] });
    const second = run(tasks, { events: [event("10:00", "11:00")], previous: asPrevious(first, tasks) });
    expect(second.moved).toEqual([]);
    expect(second.placements).toEqual(first.placements);
  });

  it("US-18: reports old and new times for a task that moved", () => {
    const r = run([task("a")], { previous: [prev("a", "13:00", "14:00")] });
    expect(r.moved).toEqual([
      {
        taskId: "a",
        title: "a",
        partIndex: 1,
        partCount: 1,
        from: { start: at("13:00"), end: at("14:00") },
        to: { start: at("09:00"), end: at("10:00") },
      },
    ]);
  });

  it("US-20: completing a task frees its time for the next one", () => {
    // "done" is no longer in the task list.
    const r = run([task("b")], { previous: [prev("done", "09:00", "10:00"), prev("b", "10:15", "11:15")] });
    expect(placed(r)).toEqual(["b 09:00-10:00 1/1"]);
    // Sorted by time, then task ID: both lines are at 09:00.
    expect(r.moved.map((m) => [m.taskId, m.to === null])).toEqual([
      ["b", false],
      ["done", true],
    ]);
  });

  it("reports a task that became flagged as removed from the calendar", () => {
    const r = run([task("a", { deadline: at("08:00") })], { previous: [prev("a", "10:00", "11:00")] });
    expect(r.moved).toEqual([
      { taskId: "a", title: "a", partIndex: 1, partCount: 1, from: { start: at("10:00"), end: at("11:00") }, to: null },
    ]);
  });

  it("keeps a block already in progress and places the rest after it", () => {
    // Started at 08:30; 30 of its minutes are still ahead, so 30 more get placed.
    const r = run([task("a", { remainingMinutes: 60 }), task("high", { priority: 1 })], {
      previous: [prev("a", "08:30", "09:30")],
    });
    expect(placed(r)).toEqual(["a 08:30-09:30 1/2", "high 09:45-10:45 1/1", "a 11:00-11:30 2/2"]);
  });

  it("is deterministic: same input in any order gives the same plan", () => {
    const tasks = [
      task("a", { priority: 2 }),
      task("b", { priority: 2, remainingMinutes: 30 }),
      task("c", { priority: 4, deadline: at("15:00") }),
      task("d", { priority: 1, remainingMinutes: 120 }),
    ];
    const events = [event("11:00", "12:00"), event("09:30", "10:00")];
    expect(run([...tasks].reverse(), { events: [...events].reverse() })).toEqual(run(tasks, { events }));
  });
});

describe("schedule: invariants", () => {
  it("never overlaps events or other tasks, and keeps buffers around both", () => {
    const events = [event("09:20", "10:00"), event("11:05", "11:50"), event("14:00", "15:30")];
    const tasks = Array.from({ length: 8 }, (_, i) =>
      task(`t${i}`, { priority: (i % 5) + 1, remainingMinutes: 25 + i * 15 }),
    );
    const r = run(tasks, { events });
    const bufferMs = 15 * 60_000;
    const busy = [
      ...events.map((e) => (e.kind === "timed" ? e : null)).filter((e) => e !== null),
      ...r.placements,
    ];
    for (const p of r.placements) {
      expect(p.start.getTime()).toBeGreaterThanOrEqual(NOW.getTime());
      for (const other of busy) {
        if (other === p) continue;
        const apart = p.end.getTime() + bufferMs <= other.start.getTime() || other.end.getTime() + bufferMs <= p.start.getTime();
        expect(apart, `${fmt(p)} is too close to ${hm(other.start)}-${hm(other.end)}`).toBe(true);
      }
    }
  });

  it("returns placements sorted by start", () => {
    const r = run([task("a", { priority: 3 }), task("b", { priority: 1 }), task("c", { priority: 2 })]);
    const starts = r.placements.map((p) => p.start.getTime());
    expect(starts).toEqual([...starts].sort((x, y) => x - y));
  });

  it("rejects invalid input", () => {
    expect(() => run([task("a", { priority: 0 })])).toThrow(RangeError);
    expect(() => run([task("a", { priority: 6 })])).toThrow(RangeError);
    expect(() => run([task("a", { remainingMinutes: -5 })])).toThrow(RangeError);
    expect(() => run([task("a")], { minChunkMinutes: 0 })).toThrow(RangeError);
    expect(() => run([task("a"), task("a")])).toThrow(RangeError);
  });
});
