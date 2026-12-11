import { describe, expect, it } from "vitest";
import { alignSlotStarts, fitTask } from "../split";
import type { Interval } from "../types";

const at = (hhmm: string) => new Date(`2026-12-14T${hhmm}:00Z`);
const slot = (start: string, end: string): Interval => ({ start: at(start), end: at(end) });
const fmt = (chunks: Interval[] | null) =>
  chunks?.map((c) => `${c.start.toISOString().slice(11, 16)}-${c.end.toISOString().slice(11, 16)}`) ?? null;

describe("fitTask", () => {
  it("places the whole task in the earliest slot that fits", () => {
    expect(fmt(fitTask([slot("09:00", "09:30"), slot("10:00", "12:00")], 60, 15, true))).toEqual(["10:00-11:00"]);
  });

  it("US-08: prefers one whole block over splitting into earlier gaps", () => {
    expect(fmt(fitTask([slot("09:00", "09:40"), slot("10:00", "10:40"), slot("11:00", "13:00")], 60, 15, true))).toEqual([
      "11:00-12:00",
    ]);
  });

  it("US-08: splits across gaps when no single gap fits", () => {
    expect(fmt(fitTask([slot("09:00", "10:00"), slot("11:00", "12:00")], 90, 15, true))).toEqual([
      "09:00-10:00",
      "11:00-11:30",
    ]);
  });

  it("US-10: skips gaps shorter than the minimum chunk", () => {
    expect(fmt(fitTask([slot("09:00", "09:10"), slot("10:00", "10:40"), slot("11:00", "11:40")], 60, 15, true))).toEqual([
      "10:00-10:40",
      "11:00-11:20",
    ]);
  });

  it("US-10: never leaves a leftover under the minimum chunk", () => {
    // 50 + 10 would leave a 10-minute piece; take 45 + 15 instead.
    expect(fmt(fitTask([slot("09:00", "09:50"), slot("10:00", "10:40")], 60, 15, true))).toEqual([
      "09:00-09:45",
      "10:00-10:15",
    ]);
  });

  it("US-10: places a task shorter than the minimum chunk as one block", () => {
    expect(fmt(fitTask([slot("09:00", "09:10")], 10, 15, true))).toEqual(["09:00-09:10"]);
  });

  it("US-11: returns null rather than a partial placement", () => {
    expect(fitTask([slot("09:00", "10:00"), slot("11:00", "11:30")], 120, 15, true)).toBeNull();
  });

  it("does not split an unsplittable task", () => {
    expect(fitTask([slot("09:00", "10:00"), slot("11:00", "12:00")], 90, 15, false)).toBeNull();
  });

  it("returns null when there are no slots", () => {
    expect(fitTask([], 30, 15, true)).toBeNull();
  });
});

describe("alignSlotStarts", () => {
  it("rounds each slot's start up to the next quarter hour and keeps its end", () => {
    expect(fmt(alignSlotStarts([slot("09:07", "10:00"), slot("10:47", "12:03")], 15))).toEqual([
      "09:15-10:00",
      "11:00-12:03",
    ]);
  });

  it("leaves starts already on a quarter hour alone", () => {
    expect(fmt(alignSlotStarts([slot("09:00", "09:20"), slot("09:45", "10:00")], 15))).toEqual(["09:00-09:20", "09:45-10:00"]);
  });

  it("drops slots that rounding leaves empty", () => {
    expect(fmt(alignSlotStarts([slot("09:01", "09:14"), slot("09:20", "09:30")], 15))).toEqual([]);
  });

  it("rounds seconds up too", () => {
    const s = { start: new Date("2026-12-14T09:00:30Z"), end: at("10:00") };
    expect(fmt(alignSlotStarts([s], 15))).toEqual(["09:15-10:00"]);
  });
});
