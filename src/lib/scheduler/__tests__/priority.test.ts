import { describe, expect, it } from "vitest";
import { isUrgent, rankTasks } from "../priority";
import type { SchedulerTask } from "../types";

const NOW = new Date("2026-12-14T09:00:00Z");
const hoursFromNow = (h: number) => new Date(NOW.getTime() + h * 3600_000);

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

const ids = (tasks: SchedulerTask[]) => tasks.map((t) => t.id);

describe("isUrgent", () => {
  it("US-13: a deadline less than 24 hours away is urgent", () => {
    expect(isUrgent(task("a", { deadline: hoursFromNow(23.9) }), NOW)).toBe(true);
    expect(isUrgent(task("a", { deadline: hoursFromNow(24) }), NOW)).toBe(false);
    expect(isUrgent(task("a"), NOW)).toBe(false);
  });

  it("a deadline already passed is not urgent (it gets flagged instead)", () => {
    expect(isUrgent(task("a", { deadline: hoursFromNow(-1) }), NOW)).toBe(false);
  });
});

describe("rankTasks", () => {
  it("US-12: ranks by score, 1 = highest", () => {
    const ranked = rankTasks([task("p5", { priority: 5 }), task("p1", { priority: 1 }), task("p3", { priority: 3 })], NOW);
    expect(ids(ranked)).toEqual(["p1", "p3", "p5"]);
  });

  it("US-13: an urgent task outranks every task scored 2-5", () => {
    const ranked = rankTasks(
      [task("p2", { priority: 2 }), task("urgent-p5", { priority: 5, deadline: hoursFromNow(5) })],
      NOW,
    );
    expect(ids(ranked)).toEqual(["urgent-p5", "p2"]);
  });

  it("US-13: an urgent task outranks a score-1 task", () => {
    const ranked = rankTasks(
      [task("p1", { priority: 1 }), task("urgent-p4", { priority: 4, deadline: hoursFromNow(5) })],
      NOW,
    );
    expect(ids(ranked)).toEqual(["urgent-p4", "p1"]);
  });

  it("US-13: a score-1 task with a deadline 24+ hours away is not urgent", () => {
    const ranked = rankTasks(
      [task("p1", { priority: 1, deadline: hoursFromNow(30) }), task("urgent-p5", { priority: 5, deadline: hoursFromNow(23) })],
      NOW,
    );
    expect(ids(ranked)).toEqual(["urgent-p5", "p1"]);
  });

  it("US-13: score-1 tasks still outrank non-urgent tasks scored 2-5", () => {
    const ranked = rankTasks([task("p2", { priority: 2, deadline: hoursFromNow(30) }), task("p1", { priority: 1 })], NOW);
    expect(ids(ranked)).toEqual(["p1", "p2"]);
  });

  it("US-13: among urgent tasks, the earliest deadline goes first, whatever the score", () => {
    const ranked = rankTasks(
      [
        task("p1-later", { priority: 1, deadline: hoursFromNow(10) }),
        task("p5-sooner", { priority: 5, deadline: hoursFromNow(3) }),
      ],
      NOW,
    );
    expect(ids(ranked)).toEqual(["p5-sooner", "p1-later"]);
  });

  it("US-14: tasks without a deadline rank on score alone; ties go to the earlier deadline", () => {
    const ranked = rankTasks(
      [
        task("p3-none", { priority: 3 }),
        task("p3-later", { priority: 3, deadline: hoursFromNow(72) }),
        task("p3-sooner", { priority: 3, deadline: hoursFromNow(48) }),
        task("p2-none", { priority: 2 }),
      ],
      NOW,
    );
    expect(ids(ranked)).toEqual(["p2-none", "p3-sooner", "p3-later", "p3-none"]);
  });

  it("breaks remaining ties by list order, then id, so results are deterministic", () => {
    const tasks = [task("b", { sortOrder: 1 }), task("c", { sortOrder: 0 }), task("a", { sortOrder: 1 })];
    expect(ids(rankTasks(tasks, NOW))).toEqual(["c", "a", "b"]);
    expect(ids(rankTasks([...tasks].reverse(), NOW))).toEqual(["c", "a", "b"]);
  });

  it("does not mutate its input", () => {
    const tasks = [task("p5", { priority: 5 }), task("p1", { priority: 1 })];
    rankTasks(tasks, NOW);
    expect(ids(tasks)).toEqual(["p5", "p1"]);
  });
});
