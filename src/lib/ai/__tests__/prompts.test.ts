import { describe, expect, it } from "vitest";
import {
  describeLocalNow,
  explainMoveUserMessage,
  normalizeDuration,
  normalizeParsedTask,
  parseTaskUserMessage,
  type ParsedTaskOutput,
} from "../prompts";

const NOW = new Date("2026-12-10T17:15:00Z"); // Thursday 09:15 in Los Angeles
const LA = "America/Los_Angeles";

function output(overrides: Partial<ParsedTaskOutput> = {}): ParsedTaskOutput {
  return {
    title: "Finish report",
    durationMinutes: 120,
    durationWasGiven: true,
    priority: 2,
    deadlineDate: "2026-12-11",
    deadlineTime: null,
    splittable: true,
    ...overrides,
  };
}

describe("describeLocalNow", () => {
  it("gives the weekday and local time, so relative dates resolve in the user's zone", () => {
    expect(describeLocalNow(NOW, LA)).toBe("Thursday, 2026-12-10 09:15 (America/Los_Angeles)");
    expect(describeLocalNow(new Date("2026-12-11T03:00:00Z"), LA)).toContain("Thursday, 2026-12-10 19:00");
  });

  it("puts the current local time in the parse prompt", () => {
    expect(parseTaskUserMessage("call mom", NOW, LA)).toContain("Thursday, 2026-12-10 09:15");
  });
});

describe("normalizeDuration", () => {
  it("rounds to 5 minutes and clamps to 5 minutes-24 hours", () => {
    expect(normalizeDuration(92)).toBe(90);
    expect(normalizeDuration(0)).toBe(5);
    expect(normalizeDuration(5000)).toBe(1440);
    expect(normalizeDuration(Number.NaN)).toBe(60);
  });
});

describe("normalizeParsedTask", () => {
  it("converts a date-only deadline to the end of that local day, in UTC", () => {
    // 23:59 Friday in Los Angeles (UTC-8) is 07:59Z Saturday.
    expect(normalizeParsedTask(output(), "x", LA).deadline?.toISOString()).toBe("2026-12-12T07:59:00.000Z");
  });

  it("uses the stated time when there is one", () => {
    expect(normalizeParsedTask(output({ deadlineTime: "17:00" }), "x", LA).deadline?.toISOString()).toBe(
      "2026-12-12T01:00:00.000Z",
    );
  });

  it("has no deadline when none was given, or when it doesn't parse", () => {
    expect(normalizeParsedTask(output({ deadlineDate: null }), "x", LA).deadline).toBeNull();
    expect(normalizeParsedTask(output({ deadlineDate: "Friday" }), "x", LA).deadline).toBeNull();
    expect(normalizeParsedTask(output({ deadlineTime: "5pm" }), "x", LA).deadline).toBeNull();
  });

  it("US-12: clamps priority to 1-5", () => {
    expect(normalizeParsedTask(output({ priority: 0 }), "x", LA).priority).toBe(1);
    expect(normalizeParsedTask(output({ priority: 9 }), "x", LA).priority).toBe(5);
  });

  it("falls back to the original note when the title comes back empty", () => {
    expect(normalizeParsedTask(output({ title: "  " }), "call the dentist", LA).title).toBe("call the dentist");
  });
});

describe("explainMoveUserMessage", () => {
  it("lists the trigger, the move, and what now sits in the old slot", () => {
    const text = explainMoveUserMessage({
      title: "Write proposal",
      partLabel: "part 1 of 2",
      from: "Thu Dec 10, 9:00 AM",
      to: "Thu Dec 10, 2:00 PM",
      trigger: "task_change",
      nowInOldSlot: [
        { title: "Pay rent", kind: "task", priority: 3, deadline: "Thu Dec 10, 5:00 PM" },
        { title: "Standup", kind: "event" },
      ],
      flagReason: null,
    });
    expect(text).toContain("Write proposal (part 1 of 2)");
    expect(text).toContain("the user added, edited, completed or deleted a task");
    expect(text).toContain("from Thu Dec 10, 9:00 AM to Thu Dec 10, 2:00 PM");
    expect(text).toContain("- Pay rent: task, priority 3 (1 = highest), due Thu Dec 10, 5:00 PM");
    expect(text).toContain("- Standup: calendar event (fixed)");
  });

  it("explains a flagged task in plain words", () => {
    const text = explainMoveUserMessage({
      title: "File taxes",
      partLabel: null,
      from: "Fri Dec 11, 10:00 AM",
      to: null,
      trigger: "cron",
      nowInOldSlot: [],
      flagReason: "deadline_unreachable",
    });
    expect(text).toContain("taken off the calendar");
    expect(text).toContain("there isn't enough free time before its deadline");
  });
});
