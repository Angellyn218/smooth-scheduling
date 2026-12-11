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
