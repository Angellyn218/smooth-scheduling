import "server-only";
import Anthropic from "@anthropic-ai/sdk";

/**
 * Optional AI helpers (step 7, "AI inside the app"). The rule: Claude interprets
 * requests and phrases explanations; the scheduler makes every scheduling decision.
 */

export const AI_MODEL = "claude-opus-5-5";

/**
 * Server-side fallback: if a safety classifier declines a request, the API
 * retries it on a suitable model inside the same call.
 */
export const FALLBACK_BETA = "server-side-fallback-2026-07-01";

/** Claude declined the request (stop_reason "refusal"). */
export class AiRefusedError extends Error {
  constructor(message = "The AI assistant declined this request.") {
    super(message);
    this.name = "AiRefusedError";
  }
}

/** Claude answered, but not in the expected shape. */
export class AiBadResponseError extends Error {
  constructor(message = "The AI assistant returned an unexpected response.") {
    super(message);
    this.name = "AiBadResponseError";
  }
}

let client: Anthropic | undefined;

/**
 * Shared client. Credentials come from the environment (ANTHROPIC_API_KEY in
 * .env.local, or an `ant auth login` profile in local dev).
 */
export function getAnthropic(): Anthropic {
  client ??= new Anthropic();
  return client;
}
