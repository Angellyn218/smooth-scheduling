import { z } from "zod";
import { localDateTimeToUtc } from "@/lib/scheduler/time-zone";

/**
 * Pure prompt text, response schemas and post-processing for the AI helpers.
 * No I/O, so it's unit-testable.
 */

/* ------------------------------------------------------------------ */
/* Shared                                                              */
/* ------------------------------------------------------------------ */

/** "Thursday, 2026-12-10 09:15" in the user's zone, so "by Friday" resolves correctly. */
export function describeLocalNow(now: Date, timeZone: string): string {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", {
      timeZone,
      weekday: "long",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    })
      .formatToParts(now)
      .map((p) => [p.type, p.value]),
  );
  return `${parts.weekday}, ${parts.year}-${parts.month}-${parts.day} ${parts.hour}:${parts.minute} (${timeZone})`;
}

/** "Thu Dec 10, 9:15 AM" in the user's zone. */
export function formatLocal(d: Date, timeZone: string): string {
  return new Intl.DateTimeFormat("en-US", {
    timeZone,
    weekday: "short",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  }).format(d);
}

const clamp = (n: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, n));

/** Whole minutes, rounded to 5, between 5 minutes and 24 hours. */
export function normalizeDuration(minutes: number): number {
  if (!Number.isFinite(minutes)) return 60;
  return clamp(Math.round(minutes / 5) * 5, 5, 24 * 60);
}

/* ------------------------------------------------------------------ */
/* Parse a sentence into a task                                        */
/* ------------------------------------------------------------------ */

export const PARSE_TASK_SYSTEM = `You turn a short to-do note into a task for a personal scheduling app.

Fields:
- title: a short, clear task title. Drop scheduling words (deadlines, durations, priority words).
- durationMinutes: how long the work takes. Use the stated time if given ("~2 hrs" is 120); otherwise give a realistic estimate.
- durationWasGiven: true only if the note states a duration.
- priority: 1 = highest, 5 = lowest. Words like "important", "critical" or "urgent" mean 1 or 2; "whenever", "someday" or "low priority" mean 4 or 5; otherwise 3.
- deadlineDate / deadlineTime: the deadline in the user's local time, as YYYY-MM-DD and HH:mm (24-hour). Resolve relative dates ("Friday", "tomorrow", "next week") from the current local date. "By Friday" with no time means the end of Friday: 23:59. Use null for both when there is no deadline.
- splittable: false only for things that must happen in one sitting (an exam, an appointment, a call, a haircut); true for work that can be done in pieces.`;

export function parseTaskUserMessage(text: string, now: Date, timeZone: string): string {
  return `Current local date and time: ${describeLocalNow(now, timeZone)}\n\nTo-do note:\n${text}`;
}

/** The shape Claude must return (structured output). Ranges are enforced afterwards. */
export const ParsedTaskOutput = z.object({
  title: z.string(),
  durationMinutes: z.number().int(),
  durationWasGiven: z.boolean(),
  priority: z.number().int(),
  deadlineDate: z.string().nullable().describe("YYYY-MM-DD in the user's time zone, or null"),
  deadlineTime: z.string().nullable().describe("HH:mm (24-hour) in the user's time zone, or null"),
  splittable: z.boolean(),
});
export type ParsedTaskOutput = z.infer<typeof ParsedTaskOutput>;

export type ParsedTask = {
  title: string;
  durationMinutes: number;
  durationWasGiven: boolean;
  priority: number;
  /** UTC. */
  deadline: Date | null;
  splittable: boolean;
};

/**
 * Clamps Claude's answer into valid task fields: duration 5 min-24 h in steps of
 * 5, priority 1-5, and a local deadline converted to UTC (end of day if only a
 * date was given; dropped if it doesn't parse).
 */
export function normalizeParsedTask(out: ParsedTaskOutput, fallbackTitle: string, timeZone: string): ParsedTask {
  let deadline: Date | null = null;
  if (out.deadlineDate) {
    try {
      deadline = localDateTimeToUtc(out.deadlineDate, out.deadlineTime ?? "23:59", timeZone);
    } catch {
      deadline = null;
    }
  }
  return {
    title: out.title.trim().slice(0, 200) || fallbackTitle.trim().slice(0, 200),
    durationMinutes: normalizeDuration(out.durationMinutes),
    durationWasGiven: out.durationWasGiven,
    priority: clamp(Math.round(out.priority), 1, 5),
    deadline,
    splittable: out.splittable,
  };
}

/* ------------------------------------------------------------------ */
/* Estimate a duration                                                 */
/* ------------------------------------------------------------------ */

export const ESTIMATE_DURATION_SYSTEM = `You estimate how long a to-do item takes one person to do, for a personal scheduling app.
Give a realistic estimate of focused working time in minutes, not including breaks or waiting.
Give a one-sentence reason a user can glance at.`;

export function estimateDurationUserMessage(title: string, notes: string | null): string {
  return notes ? `Task: ${title}\nNotes: ${notes}` : `Task: ${title}`;
}

export const DurationEstimateOutput = z.object({
  minutes: z.number().int(),
  reason: z.string(),
});
export type DurationEstimateOutput = z.infer<typeof DurationEstimateOutput>;

/* ------------------------------------------------------------------ */
/* Explain why something moved                                         */
/* ------------------------------------------------------------------ */

export const EXPLAIN_MOVE_SYSTEM = `You explain to a user why their scheduling app moved one of their tasks.
Write one or two short, friendly sentences in plain language.
Use only the facts given. If they don't show a clear cause, say the schedule was re-planned and the task moved to the next free time. Don't guess at other reasons.`;

export type MoveFacts = {
  title: string;
  partLabel: string | null;
  /** Local, formatted. Null when the block is new / removed. */
  from: string | null;
  to: string | null;
  trigger: "task_change" | "google_webhook" | "cron" | "manual";
  /** What now sits where the task used to be. */
  nowInOldSlot: { title: string; kind: "event" | "task"; priority?: number; deadline?: string | null }[];
  /** Set when the task couldn't be placed at all. */
  flagReason: string | null;
};

const TRIGGERS: Record<MoveFacts["trigger"], string> = {
  task_change: "the user added, edited, completed or deleted a task",
  google_webhook: "the user's Google Calendar changed",
  cron: "the daily morning re-plan ran",
  manual: "the user asked for a re-plan",
};

const FLAG_REASONS: Record<string, string> = {
  deadline_unreachable: "there isn't enough free time before its deadline",
  outside_planning_window: "there isn't enough free time in the next 7 days",
  no_gap_for_unsplittable: "it can't be split and no single free gap is long enough",
};

/** The facts, as plain text for the prompt. */
export function explainMoveUserMessage(f: MoveFacts): string {
  const lines = [`Task: ${f.title}${f.partLabel ? ` (${f.partLabel})` : ""}`];
  lines.push(`Re-plan happened because ${TRIGGERS[f.trigger]}.`);
  if (f.from && f.to) lines.push(`It moved from ${f.from} to ${f.to}.`);
  else if (f.to) lines.push(`It was newly scheduled at ${f.to}.`);
  else if (f.from) lines.push(`It was taken off the calendar (it was at ${f.from}).`);
  if (f.flagReason) lines.push(`It couldn't be scheduled because ${FLAG_REASONS[f.flagReason] ?? f.flagReason}.`);
  if (f.nowInOldSlot.length) {
    lines.push("Now in its old time:");
    for (const o of f.nowInOldSlot) {
      const detail =
        o.kind === "event"
          ? "calendar event (fixed)"
          : `task, priority ${o.priority ?? "?"} (1 = highest)${o.deadline ? `, due ${o.deadline}` : ""}`;
      lines.push(`- ${o.title}: ${detail}`);
    }
  }
  return lines.join("\n");
}
