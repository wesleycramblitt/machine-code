/**
 * machine_code — model-derived context budgets.
 *
 * The context window is a resource, not a fixed character cap. A model with a
 * 1M-token window should receive the full curated context; a 32k model should
 * receive it trimmed to its smaller budget with an explicit warning. Price is a
 * soft limit: record it, warn on unusual cost, but never silently drop
 * task-critical bytes.
 */
import type { ContextKind, ContextSection } from "./types.js";

/** Conservative characters per token for prompt estimation. */
export const CHARS_PER_TOKEN = 4;

/** Keep room for the response and provider overhead. */
const MIN_OUTPUT_RESERVE = 8_000;
const PROVIDER_RESERVE = 4_000;

/**
 * Default share of the context window a single response may use. The request
 * budget scales with the model instead of a flat constant: a 1M window gets
 * ~100k, a 32k window gets the 8k floor. `max_output_tokens` still overrides.
 */
const OUTPUT_SHARE = 0.1;
const MIN_OUTPUT_TOKENS = 8_000;

export interface OutputBudgetInput {
  contextWindowTokens: number;
  /** Tokens the rendered request will spend (system + messages). */
  inputTokens: number;
  /** The model's own per-response ceiling; 0/undefined means "window". */
  modelMaxTokens: number;
  /** Explicit agent/machine `max_output_tokens`; wins over the share. */
  ceiling?: number;
}

/**
 * Tokens to request for one response. Two physical limits apply: the model's
 * own maximum and the window left after the request is sent. The default is a
 * share of the window, not a fixed cap; an explicit ceiling may raise or lower
 * it but cannot exceed either limit.
 */
export function requestedOutputTokens(input: OutputBudgetInput): number {
  const window = Math.max(8_000, Math.floor(input.contextWindowTokens));
  const modelMax = input.modelMaxTokens > 0 ? Math.floor(input.modelMaxTokens) : window;
  const inputTokens = Math.max(0, Math.floor(input.inputTokens));
  const headroom = Math.max(1, window - inputTokens - PROVIDER_RESERVE);
  const share = Math.max(MIN_OUTPUT_TOKENS, Math.floor(window * OUTPUT_SHARE));
  const wanted = input.ceiling === undefined ? share : Math.max(1, Math.floor(input.ceiling));
  return Math.max(1, Math.min(wanted, modelMax, headroom));
}

export interface ContextBudget {
  contextWindowTokens: number;
  outputReserveTokens: number;
  inputTokens: number;
  inputChars: number;
}

/**
 * Default share of the context window a request may occupy. The budget scales
 * with the model: a 1M-token model gets room to keep its working set, while the
 * remaining share stays free for the response and provider overhead.
 */
export const DEFAULT_INPUT_SHARE = 0.9;

/**
 * Input budget for one request. `expectedOutputTokens` is the role's expected
 * response, not the model's maximum. A model that supports 384k output does
 * not need 384k reserved when the run asks for 2k.
 *
 * The budget scales with the model window, capped at `DEFAULT_INPUT_SHARE` of
 * it: a 1M-token model gets room to keep its working set, a small model keeps
 * its smaller window. The window is an upper bound, never a target.
 */
export function contextBudget(
  contextWindowTokens: number,
  expectedOutputTokens: number,
): ContextBudget {
  const window = Math.max(8_000, Math.floor(contextWindowTokens));
  const reserve = Math.max(MIN_OUTPUT_RESERVE, Math.floor(expectedOutputTokens)) + PROVIDER_RESERVE;
  const windowInputTokens = Math.max(4_000, window - reserve);
  const shareTokens = Math.max(1_000, Math.floor(window * DEFAULT_INPUT_SHARE));
  const inputTokens = Math.max(1_000, Math.min(windowInputTokens, shareTokens));
  const inputChars = inputTokens * CHARS_PER_TOKEN;
  return {
    contextWindowTokens: window,
    outputReserveTokens: reserve,
    inputTokens,
    inputChars,
  };
}

/** Estimated input cost in USD for a token count and a per-million price. */
export function inputCost(tokens: number, pricePerMillion: number): number {
  if (!Number.isFinite(tokens) || !Number.isFinite(pricePerMillion) || tokens <= 0 || pricePerMillion <= 0) {
    return 0;
  }
  return (tokens / 1_000_000) * pricePerMillion;
}

/** Move a character count to a token estimate. */
export function charsToTokens(chars: number): number {
  return Math.ceil(Math.max(0, chars) / CHARS_PER_TOKEN);
}

/**
 * Map a context kind onto its budget section. Sections mirror the composer
 * exclusion sections 1:1: `files` counts `kind:file` and `kind:external`,
 * never knowledge or references. Unknown kinds fall into `files`.
 */
export function sectionForKind(kind: ContextKind | string): ContextSection {
  switch (kind) {
    case "issue":
      return "issues";
    case "docs":
      return "docs";
    case "reference":
      return "references";
    case "skill":
      return "skills";
    case "tool":
      return "tools";
    case "script":
      return "scripts";
    case "parent-run":
    case "epic":
    case "feature":
    case "task":
      return "parents";
    case "file":
    case "external":
    default:
      return "files";
  }
}

export interface SectionBudgets {
  /** Usable input budget in chars: limit - response reserve. No per-section caps: priority decides. */
  budget: number;
  responseReserveChars: number;
}

/**
 * Usable input budget. `limitChars` is the model input budget
 * (already `limit - response_reserve` when callers pass
 * `contextBudget().inputChars`); pass a reserve here only when starting
 * from the raw window size. Per-section chars are recorded for
 * observability, never enforced as caps — role-aware priority decides
 * what yields first.
 */
export function sectionBudgets(limitChars: number, responseReserveChars = 0): SectionBudgets {
  const reserve = Math.max(0, Math.floor(responseReserveChars));
  const budget = Math.max(1024, Math.floor(limitChars) - reserve);
  return { budget, responseReserveChars: reserve };
}

/**
 * Rendered wrapper overhead for one context block, mirroring
 * assembleContext, so the composer preview can estimate real costs without
 * assembling.
 */
export function blockOverhead(kind: string, ref: string, origin: string, depth?: number): number {
  const attrs = [
    `kind="${kind}"`,
    `source="${ref.replace(/"/g, "'")}"`,
    `origin="${origin}"`,
    ...(depth !== undefined ? [`depth="${depth}"`] : []),
  ];
  return `<context-block ${attrs.join(" ")}>\n`.length + "\n</context-block>".length + 1;
}
