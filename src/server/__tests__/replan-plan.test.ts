import { describe, expect, it } from "vitest";
import type { Placement } from "@/lib/scheduler/types";
import {
  buildScheduleInput,
  planBlockChanges,
  sameFlags,
  toBusyBlocks,
  toSchedulerTask,
  type BlockRow,
  type EventRow,
  type TaskRow,
} from "../replan-plan";

const at = (hhmm: string) => new Date(`2026-12-14T${hhmm}:00Z`);

function event(overrides: Partial<EventRow> = {}): EventRow {
  return {
    isAllDay: false,
    start: at("10:00"),
    end: at("11:00"),
    startDate: null,
    endDate: null,
    status: "confirmed",
    responseStatus: null,
    transparency: "opaque",
    isAppManaged: false,
    ...overrides,
  };
}

function taskRow(overrides: Partial<TaskRow> = {}): TaskRow {
  return {
    id: "t1",
    title: "Write report",
    remainingMinutes: 60,
    priority: 2,
    deadline: null,
    splittable: true,
    sortOrder: 0,
    isLocked: false,
    lockedStart: null,
    lockedEnd: null,
    ...overrides,
  };
}

function block(id: string, taskId: string, start: string, end: string, partIndex = 1, partCount = 1): BlockRow {
  return { id, taskId, title: taskId, start: at(start), end: at(end), partIndex, partCount, googleEventId: `g-${id}` };
}

function placement(taskId: string, start: string, end: string, partIndex = 1, partCount = 1): Placement {
  return { taskId, start: at(start), end: at(end), partIndex, partCount };
}

describe("toBusyBlocks", () => {
  it("US-01: turns timed events into timed busy blocks", () => {
    expect(toBusyBlocks([event()])).toEqual([{ kind: "timed", start: at("10:00"), end: at("11:00") }]);
  });

  it("US-22: turns all-day events into all-day busy blocks", () => {
    expect(toBusyBlocks([event({ isAllDay: true, start: null, end: null, startDate: "2026-12-14", endDate: "2026-12-15" })])).toEqual([
      { kind: "allDay", startDate: "2026-12-14", endDate: "2026-12-15" },
    ]);
  });

  it("skips declined, cancelled, 'show as free' and app-made events", () => {
    expect(
      toBusyBlocks([
        event({ responseStatus: "declined" }),
        event({ status: "cancelled" }),
        event({ transparency: "transparent" }),
        event({ isAppManaged: true }),
      ]),
    ).toEqual([]);
  });
});

describe("toSchedulerTask", () => {
  it("US-26: maps a locked task to its locked time", () => {
    const t = toSchedulerTask(taskRow({ isLocked: true, lockedStart: at("09:00"), lockedEnd: at("10:00") }));
    expect(t.locked).toEqual({ start: at("09:00"), end: at("10:00") });
  });

  it("treats a task as flexible when it isn't locked", () => {
    expect(toSchedulerTask(taskRow()).locked).toBeNull();
  });
});

describe("buildScheduleInput", () => {
  it("passes settings through and names previous blocks by task title", () => {
    const input = buildScheduleInput(
      at("09:00"),
      { timeZone: "America/Los_Angeles", bufferMinutes: 15, planningWindowDays: 7, minChunkMinutes: 15 },
      [],
      [taskRow()],
      [{ ...block("b1", "t1", "10:00", "11:00"), title: "Write report" }],
    );
    expect(input).toMatchObject({ timeZone: "America/Los_Angeles", windowDays: 7, bufferMinutes: 15, minChunkMinutes: 15 });
    expect(input.previous[0]?.title).toBe("Write report");
  });
});

describe("planBlockChanges", () => {
  it("changes nothing when the plan is the same", () => {
    expect(planBlockChanges([block("b1", "t1", "09:00", "10:00")], [placement("t1", "09:00", "10:00")])).toEqual({
      updates: [],
      inserts: [],
      deletes: [],
    });
  });

  it("updates a moved block in place, so it keeps its Google event", () => {
    const changes = planBlockChanges([block("b1", "t1", "09:00", "10:00")], [placement("t1", "13:00", "14:00")]);
    expect(changes.updates).toEqual([{ id: "b1", placement: placement("t1", "13:00", "14:00") }]);
    expect(changes.inserts).toEqual([]);
  });

  it("US-09: updates a block whose part label changed, even at the same time", () => {
    const changes = planBlockChanges(
      [block("b1", "t1", "09:00", "10:00")],
      [placement("t1", "09:00", "10:00", 1, 2), placement("t1", "11:00", "11:30", 2, 2)],
    );
    expect(changes.updates.map((u) => u.id)).toEqual(["b1"]);
    expect(changes.inserts).toEqual([placement("t1", "11:00", "11:30", 2, 2)]);
  });

  it("US-20: deletes blocks of a task that's gone, keeping the Google event ID for cleanup", () => {
    expect(planBlockChanges([block("b1", "done", "09:00", "10:00")], []).deletes).toEqual([
      { id: "b1", googleEventId: "g-b1" },
    ]);
  });

  it("deletes the extra block when a task needs fewer parts", () => {
    const changes = planBlockChanges(
      [block("b1", "t1", "09:00", "09:30", 1, 2), block("b2", "t1", "11:00", "11:30", 2, 2)],
      [placement("t1", "09:00", "10:00")],
    );
    expect(changes.updates.map((u) => u.id)).toEqual(["b1"]);
    expect(changes.deletes).toEqual([{ id: "b2", googleEventId: "g-b2" }]);
  });

  it("pairs a task's blocks in time order, whatever order the rows arrive in", () => {
    const changes = planBlockChanges(
      [block("late", "t1", "13:00", "13:30", 2, 2), block("early", "t1", "09:00", "09:30", 1, 2)],
      [placement("t1", "09:00", "09:30", 1, 2), placement("t1", "14:00", "14:30", 2, 2)],
    );
    expect(changes.updates).toEqual([{ id: "late", placement: placement("t1", "14:00", "14:30", 2, 2) }]);
  });
});

describe("sameFlags", () => {
  const f = (taskId: string, reason: string) => ({ taskId, reason });

  it("matches the same flags in any order", () => {
    expect(sameFlags([f("a", "deadline_unreachable"), f("b", "outside_planning_window")], [f("b", "outside_planning_window"), f("a", "deadline_unreachable")])).toBe(true);
    expect(sameFlags([], [])).toBe(true);
  });

  it("notices a new, removed or changed flag", () => {
    expect(sameFlags([], [f("a", "deadline_unreachable")])).toBe(false);
    expect(sameFlags([f("a", "deadline_unreachable")], [])).toBe(false);
    expect(sameFlags([f("a", "deadline_unreachable")], [f("a", "outside_planning_window")])).toBe(false);
  });
});
