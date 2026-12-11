import { describe, expect, it } from "vitest";
import {
  describeUndo,
  fieldsFromSnapshot,
  remainingAfterDurationChange,
  snapshotTask,
  undoValues,
  type TaskFields,
} from "../task-change";

const NOW = new Date("2026-12-14T09:00:00Z");

function fields(overrides: Partial<TaskFields> = {}): TaskFields {
  return {
    title: "Write report",
    notes: null,
    durationMinutes: 120,
    priority: 2,
    deadline: new Date("2026-12-18T23:59:00Z"),
    remainingMinutes: 90,
    status: "todo",
    completedAt: null,
    isLocked: false,
    lockedStart: null,
    lockedEnd: null,
    splittable: true,
    deletedAt: null,
    sortOrder: 3,
    ...overrides,
  };
}

describe("snapshotTask / fieldsFromSnapshot", () => {
  it("US-19: round-trips every editable field, dates included", () => {
    const t = fields({ isLocked: true, lockedStart: new Date("2026-12-15T10:00:00Z"), lockedEnd: new Date("2026-12-15T11:30:00Z") });
    expect(fieldsFromSnapshot(snapshotTask(t))).toEqual(t);
  });

  it("stores dates as ISO strings, so the snapshot fits in JSON", () => {
    const snap = snapshotTask(fields());
    expect(JSON.parse(JSON.stringify(snap))).toEqual(snap);
    expect(snap.deadline).toBe("2026-12-18T23:59:00.000Z");
  });
});

describe("undoValues", () => {
  it("US-19: undoing a create soft-deletes the new task", () => {
    expect(undoValues({ kind: "create", taskId: "t1", before: null }, NOW)).toEqual({ deletedAt: NOW });
  });

  it("US-19: undoing a complete puts the task back to do", () => {
    const before = snapshotTask(fields());
    const values = undoValues({ kind: "complete", taskId: "t1", before }, NOW);
    expect(values.status).toBe("todo");
    expect(values.completedAt).toBeNull();
  });

  it("US-19: undoing a delete restores the task", () => {
    const values = undoValues({ kind: "delete", taskId: "t1", before: snapshotTask(fields()) }, NOW);
    expect(values.deletedAt).toBeNull();
  });

  it("US-19: undoing an edit restores every field", () => {
    const before = fields({ title: "Old title", priority: 4, deadline: null });
    expect(undoValues({ kind: "update", taskId: "t1", before: snapshotTask(before) }, NOW)).toEqual(before);
  });

  it("US-19/US-26: undoing a lock unlocks; undoing an unlock re-locks at the same time", () => {
    const locked = fields({ isLocked: true, lockedStart: new Date("2026-12-15T10:00:00Z"), lockedEnd: new Date("2026-12-15T11:30:00Z") });
    expect(undoValues({ kind: "lock", taskId: "t1", before: snapshotTask(fields()) }, NOW).isLocked).toBe(false);
    expect(undoValues({ kind: "unlock", taskId: "t1", before: snapshotTask(locked) }, NOW)).toMatchObject({
      isLocked: true,
      lockedStart: locked.lockedStart,
      lockedEnd: locked.lockedEnd,
    });
  });
});

describe("describeUndo", () => {
  it("names the change and the task", () => {
    expect(describeUndo({ kind: "complete", taskId: "t1", before: null }, "Write report")).toBe('Undid completing "Write report"');
  });
});

describe("remainingAfterDurationChange", () => {
  it("keeps minutes already done", () => {
    // 30 of 120 done; now 90 long -> 60 left.
    expect(remainingAfterDurationChange(120, 90, 90)).toBe(60);
  });

  it("never goes below zero or above the new duration", () => {
    expect(remainingAfterDurationChange(120, 30, 60)).toBe(0);
    expect(remainingAfterDurationChange(60, 60, 30)).toBe(30);
  });
});
