import "server-only";
import { betaZodOutputFormat } from "@anthropic-ai/sdk/helpers/beta/zod";
import { AI_MODEL, AiBadResponseError, AiRefusedError, FALLBACK_BETA, getAnthropic } from "./client";
import {
  DurationEstimateOutput,
  ESTIMATE_DURATION_SYSTEM,
  EXPLAIN_MOVE_SYSTEM,
  PARSE_TASK_SYSTEM,
  ParsedTaskOutput,
  estimateDurationUserMessage,
  explainMoveUserMessage,
  normalizeDuration,
  normalizeParsedTask,
  parseTaskUserMessage,
  type MoveFacts,
  type ParsedTask,
} from "./prompts";

/**
 * The three AI helpers. Each is one short request at low effort: these are
 * quick interpretation jobs, and the user is waiting on them in the UI.
 */
const COMMON = {
  model: AI_MODEL,
  max_tokens: 4000,
  output_config: { effort: "low" as const },
  betas: [FALLBACK_BETA],
  fallbacks: "default" as const,
};

/** Turns "finish report by Friday, ~2 hrs, important" into task fields. */
export async function parseTask(text: string, now: Date, timeZone: string): Promise<ParsedTask> {
  const response = await getAnthropic().beta.messages.parse({
    ...COMMON,
    system: PARSE_TASK_SYSTEM,
    messages: [{ role: "user", content: parseTaskUserMessage(text, now, timeZone) }],
    output_config: { ...COMMON.output_config, format: betaZodOutputFormat(ParsedTaskOutput) },
  });
  if (response.stop_reason === "refusal") throw new AiRefusedError();
  if (!response.parsed_output) throw new AiBadResponseError();
  return normalizeParsedTask(response.parsed_output, text, timeZone);
}

/** Estimates focused working time for a task, in minutes (rounded to 5). */
export async function estimateDuration(
  title: string,
  notes: string | null,
): Promise<{ minutes: number; reason: string }> {
  const response = await getAnthropic().beta.messages.parse({
    ...COMMON,
    system: ESTIMATE_DURATION_SYSTEM,
    messages: [{ role: "user", content: estimateDurationUserMessage(title, notes) }],
    output_config: { ...COMMON.output_config, format: betaZodOutputFormat(DurationEstimateOutput) },
  });
  if (response.stop_reason === "refusal") throw new AiRefusedError();
  if (!response.parsed_output) throw new AiBadResponseError();
  return { minutes: normalizeDuration(response.parsed_output.minutes), reason: response.parsed_output.reason.trim() };
}

/** One or two sentences on why a task moved, from facts the app computed. */
export async function explainMove(facts: MoveFacts): Promise<string> {
  const response = await getAnthropic().beta.messages.create({
    ...COMMON,
    system: EXPLAIN_MOVE_SYSTEM,
    messages: [{ role: "user", content: explainMoveUserMessage(facts) }],
  });
  if (response.stop_reason === "refusal") throw new AiRefusedError();
  const text = response.content
    .flatMap((b) => (b.type === "text" ? [b.text] : []))
    .join("")
    .trim();
  if (!text) throw new AiBadResponseError();
  return text;
}
