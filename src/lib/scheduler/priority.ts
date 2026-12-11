import type { SchedulerTask } from "./types";

const URGENT_MS = 24 * 60 * 60 * 1000;

/** US-13: the deadline is still ahead, and less than 24 hours away. */
export function isUrgent(task: SchedulerTask, now: Date): boolean {
  if (!task.deadline) return false;
  const left = task.deadline.getTime() - now.getTime();
  return left > 0 && left < URGENT_MS;
}

/**
 * Ranking tiers, highest first (US-13):
 * 0. urgent, any score: deadline under 24 hours away
 * 1. score 1
 * 2. everything else
 */
function tier(task: SchedulerTask, now: Date): number {
  if (isUrgent(task, now)) return 0;
  return task.priority === 1 ? 1 : 2;
}

/** Earlier deadline first; no deadline last. (Not a subtraction: Infinity - Infinity is NaN.) */
function compareDeadlines(a: SchedulerTask, b: SchedulerTask): number {
  if (!a.deadline || !b.deadline) return (a.deadline ? 0 : 1) - (b.deadline ? 0 : 1);
  return a.deadline.getTime() - b.deadline.getTime();
}

function compare(a: SchedulerTask, b: SchedulerTask, now: Date): number {
  const ta = tier(a, now);
  const tb = tier(b, now);
  if (ta !== tb) return ta - tb;

  // Urgent tasks race their deadlines, so the soonest goes first; elsewhere score
  // leads and the deadline breaks ties (US-12, US-14).
  const byDeadline = compareDeadlines(a, b);
  const byScore = a.priority - b.priority;
  const first = ta === 0 ? byDeadline : byScore;
  const second = ta === 0 ? byScore : byDeadline;
  if (first !== 0) return first;
  if (second !== 0) return second;

  if (a.sortOrder !== b.sortOrder) return a.sortOrder - b.sortOrder;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/** Tasks in the order the scheduler places them. Deterministic; does not mutate the input. */
export function rankTasks(tasks: SchedulerTask[], now: Date): SchedulerTask[] {
  return [...tasks].sort((a, b) => compare(a, b, now));
}
