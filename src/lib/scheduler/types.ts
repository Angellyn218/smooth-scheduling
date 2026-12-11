/**
 * Shared scheduler types. The scheduler is pure: no database, Google, Next.js,
 * or clock access. Callers pass `now` in.
 */

/** A span of time in UTC. `end` is exclusive. */
export type Interval = { start: Date; end: Date };

/** Something with a fixed start and end: an event, or a locked task (US-01, US-26). */
export type TimedBlock = { kind: "timed"; start: Date; end: Date };

/**
 * An all-day event. Dates are "YYYY-MM-DD" in the user's time zone, and
 * `endDate` is exclusive (Google's convention). Blocks every day it covers (US-22).
 */
export type AllDayBlock = { kind: "allDay"; startDate: string; endDate: string };

export type BusyBlock = TimedBlock | AllDayBlock;

export type AvailabilityInput = {
  now: Date;
  /** IANA zone, e.g. "America/Los_Angeles". Drives day boundaries. */
  timeZone: string;
  /** Planning window length in local calendar days, today included (US-28). */
  windowDays: number;
  /** Buffer before and after every timed block, in minutes (US-06, US-07). */
  bufferMinutes: number;
  busy: BusyBlock[];
};

/* ------------------------------------------------------------------ */
/* Scheduling (step 7)                                                 */
/* ------------------------------------------------------------------ */

/** A to-do item the scheduler places (US-02, US-03). */
export type SchedulerTask = {
  id: string;
  title: string;
  /** Minutes still to place, counted from `now`. */
  remainingMinutes: number;
  /** 1 = highest, 5 = lowest (US-12). */
  priority: number;
  deadline: Date | null;
  /** False for things that can't be chopped up (e.g. an exam). */
  splittable: boolean;
  /** Manual list order; last tie-breaker before `id`. */
  sortOrder: number;
  /** Set when the user dragged it to a time (US-26). Never moved. */
  locked: Interval | null;
};

/** One placed block of a task. Parts are 1-based (US-09). */
export type Placement = {
  taskId: string;
  start: Date;
  end: Date;
  partIndex: number;
  partCount: number;
};

/** A block from the current plan. Carries the title so removed tasks can still be named in "what moved". */
export type PreviousPlacement = Placement & { title: string };

export type FlagReason = "deadline_unreachable" | "outside_planning_window" | "no_gap_for_unsplittable";

/** A task that couldn't be placed, and why (US-11, US-16). Never placed partially. */
export type FlaggedTask = { taskId: string; title: string; reason: FlagReason };

/** One line of the "what moved" summary (US-18). `null` = newly placed / removed. */
export type MovedItem = {
  taskId: string;
  title: string;
  partIndex: number;
  partCount: number;
  from: Interval | null;
  to: Interval | null;
};

export type ScheduleInput = {
  now: Date;
  timeZone: string;
  windowDays: number;
  bufferMinutes: number;
  /** Shortest chunk a task may be split into (US-10). */
  minChunkMinutes: number;
  /** Calendar events that block time. Never moved (US-01). */
  events: BusyBlock[];
  /** Open tasks: not done, not deleted. */
  tasks: SchedulerTask[];
  /** The current plan, for the "what moved" summary and to keep in-progress blocks. */
  previous: PreviousPlacement[];
};

export type ScheduleResult = {
  /** Sorted by start. Includes locked tasks. */
  placements: Placement[];
  moved: MovedItem[];
  flagged: FlaggedTask[];
};
