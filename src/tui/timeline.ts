/**
 * machine_code — timeline selection and compact event descriptions.
 *
 * Streaming deltas and routine internals are coalesced into the model call or
 * hidden by default, so the timeline shows decisions, tool calls, errors, and
 * outputs instead of every checkpoint. `verbose` restores the raw stream.
 */
export interface TimelineEventLike {
  type?: unknown;
  [key: string]: unknown;
}

/** Routine internals that do not help a human follow the run. Raw mode
 * (`v`) still shows them; the default timeline keeps the story. */
const NOISE_TYPES = new Set([
  "model_delta",
  "context_ingested",
  "context_state",
  "checkpoint",
  "tools_registered",
  "map_built",
  "map_refresh",
  "map_refresh_scheduled",
  "map_semantic",
  "state_note",
  "state_focus",
  "state_plan",
  "process_started",
  "process_exited",
  "run_state",
  "run_start",
  "run_started",
  "item_linked",
  "start_requested",
  "suggestions",
  "agent_config",
  "context_assembled",
  "record_nudge",
  "closing_summary",
  "finish",
  "worktree_created",
  "branch_created",
]);

export function isTimelineEvent(event: TimelineEventLike | undefined, verbose = false): boolean {
  if (!event) return false;
  const type = String(event.type);
  if (type === "model_delta") return false;
  if (verbose) return true;
  if (NOISE_TYPES.has(type)) return false;
  // Routine per-call re-selection is noise; the first selection of each
  // attempt and any selection error stay visible.
  if (type === "model_select" && typeof event.call === "number" && event.call > 0 && !event.error) {
    return false;
  }
  return true;
}

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function num(value: unknown): number {
  const n = typeof value === "number" ? value : Number(value);
  return Number.isFinite(n) ? n : 0;
}


/**
 * One-line human summary of tool args: paths, queries, and actions instead
 * of a raw JSON blob. Used for collapsed timeline previews and compact
 * one-line descriptions.
 */
export function describeToolArgs(tool: string, args: Record<string, unknown> | null | undefined): string {
  if (!args) return "";
  const str = (value: unknown): string | undefined =>
    typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
  const num = (value: unknown): number | undefined =>
    typeof value === "number" && Number.isFinite(value) ? value : undefined;
  switch (tool) {
    case "read": {
      const path = str(args.path) ?? "?";
      const target =
        str(args.symbol) ??
        (Array.isArray(args.symbols) ? args.symbols.map(String).join(",") : undefined) ??
        str(args.section) ??
        (num(args.around) !== undefined ? `around ${num(args.around)}` : undefined) ??
        (num(args.offset) !== undefined || num(args.limit) !== undefined
          ? `${num(args.offset) ?? 1}:${num(args.limit) ?? "…"}`
          : undefined);
      return target ? `${path}#${target}` : path;
    }
    case "write": {
      const bytes = typeof args.content === "string" ? args.content.length : 0;
      const size = bytes >= 1024 ? `${(bytes / 1024).toFixed(1)} KiB` : `${bytes}b`;
      return `${str(args.path) ?? "?"} (${size})`;
    }
    case "edit": {
      const hunks = Array.isArray(args.edits) ? args.edits.length : args.oldString !== undefined ? 1 : 0;
      return `${str(args.path) ?? "?"}${hunks > 1 ? ` · ${hunks} hunks` : ""}`;
    }
    case "map": {
      const bits = [
        str(args.action) ?? "overview",
        str(args.pattern) ? `"${str(args.pattern)}"` : "",
        str(args.path) ?? "",
      ].filter(Boolean);
      return bits.join(" ") || "…";
    }
    case "search": {
      const bits = [
        str(args.pattern) ? `"${str(args.pattern)}"` : "",
        str(args.mode) && str(args.mode) !== "auto" ? str(args.mode)! : "",
        str(args.path) ?? "",
      ].filter(Boolean);
      return bits.join(" ") || "…";
    }
    case "command":
      return [str(args.action) ?? "run", str(args.name) ?? ""].filter(Boolean).join(" ");
    case "context":
      return [str(args.action) ?? "", str(args.text) ?? str(args.target) ?? str(args.id) ?? ""].filter(Boolean).join(" ");
    case "ask":
      return askSummary(args);
    case "artifact":
      return [str(args.action) ?? "", str(args.name) ?? str(args.kind) ?? ""].filter(Boolean).join(" ");
    case "skill":
      return [str(args.action) ?? "", str(args.name) ?? ""].filter(Boolean).join(" ");
    case "pr":
      return [str(args.action) ?? "", num(args.number) !== undefined ? `#${num(args.number)}` : str(args.title) ?? ""].filter(Boolean).join(" ");
    default: {
      const bits: string[] = [];
      for (const key of ["path", "name", "pattern", "query", "question", "command", "action", "target", "ref", "anchor", "file"]) {
        const value = args[key];
        if (typeof value === "string" && value.trim()) bits.push(value.trim());
        else if (typeof value === "number" && Number.isFinite(value)) bits.push(String(value));
        if (bits.join(" ").length > 80) break;
      }
      return bits.join(" ");
    }
  }
}

/** Options for describeToolSentence. */
export interface ToolSentenceOpts {
  /** True when the call is still running (no completion yet). */
  running?: boolean;
  /** True when the call failed; the sentence then reads "failed to …". */
  isError?: boolean;
  /** Short failure reason appended after ": " on error sentences. */
  error?: string;
}

/** File paths from a single `path` argument or a `files[]` argument list. */
function argPaths(args: Record<string, unknown> | null | undefined): string[] {
  if (!args) return [];
  if (Array.isArray(args.files)) {
    return args.files.map((f) => (typeof f.path === "string" && f.path.trim() ? f.path.trim() : "?"));
  }
  return typeof args.path === "string" && args.path.trim() ? [args.path.trim()] : [];
}

/** One compact value-string from args, "" when absent. */
function argValue(args: Record<string, unknown> | null | undefined, ...keys: string[]): string {
  if (!args) return "";
  return keys
    .map((k) => args[k])
    .filter((v) => typeof v === "string" || typeof v === "number")
    .join(" ")
    .trim();
}

/** Ask summary for the timeline: batched questions[0] plus a remainder count. */
function askSummary(args: Record<string, unknown> | null | undefined): string {
  if (!args) return "";
  const batch = Array.isArray(args.questions)
    ? args.questions
        .map((entry) =>
          entry && typeof entry === "object" && typeof (entry as { question?: unknown }).question === "string"
            ? ((entry as { question: string }).question)
            : "",
        )
        .filter((text) => text.trim().length > 0)
    : [];
  if (batch.length > 0) return batch.length === 1 ? batch[0]! : `${batch[0]} (+${batch.length - 1} more)`;
  return typeof args.question === "string" ? args.question : "";
}

/**
 * One plain-language sentence for a single tool call, ready to render on a
 * header line (ANSI-free). The run-detail tool header and the overview
 * activity tail both use this so they always agree. Examples: "read
 * src/foo.ts#bar", "edited 2 files: src/a.ts, src/b.ts", "ran build", and
 * "failed to read src/foo.ts: not found" when the call failed. Runs are
 * prefixed "⚡", writes/edits "✎", by the caller.
 */
export default function describeToolSentence(
  tool: string,
  args: Record<string, unknown> | null | undefined,
  opts?: ToolSentenceOpts,
): string {
  const verb = (action: string, base: string): string => (opts?.isError ? `failed to ${base}` : action);
  const paths = argPaths(args);
  const pathList = (): string =>
    paths.length === 0 ? "?" : paths.length === 1 ? paths[0]! : `${paths.length} files: ${paths.join(", ")}`;

  let sentence: string;
  switch (tool) {
    case "read":
      sentence = verb(`read ${describeToolArgs("read", args) || "?"}`, "read");
      break;
    case "write":
      sentence = verb(`wrote ${pathList()}`, "write");
      break;
    case "edit":
      sentence = verb(`edited ${pathList()}`, "edit");
      break;
    case "command":
      sentence = verb(`ran ${argValue(args, "name") || argValue(args, "action") || "command"}`, "run");
      break;
    case "inspect":
      sentence = verb(`inspected ${argValue(args, "query") || argValue(args, "path") || "…"}`, "inspect");
      break;
    case "glob":
      sentence = verb(`listed ${argValue(args, "pattern") || argValue(args, "path") || "…"}`, "list");
      break;
    case "grep":
      sentence = verb(`searched for ${argValue(args, "pattern") || "…"}`, "search for");
      break;
    case "search":
      sentence = verb(`searched for ${argValue(args, "pattern") || "…"}`, "search for");
      break;
    case "map":
      sentence = verb(`mapped ${argValue(args, "action") || "overview"}`, "map");
      break;
    case "context":
      sentence = verb(`context ${argValue(args, "action")}`.trim(), "update context");
      break;
    case "skill":
      sentence = argValue(args, "action") === "list"
        ? verb("listed skills", "list skills")
        : verb(`showed skill ${argValue(args, "name") || "…"}`, `show skill ${argValue(args, "name") || "…"}`);
      break;
    case "artifact":
      sentence = verb(`artifact ${argValue(args, "action")}`.trim(), "read artifact");
      break;
    case "ask":
      sentence = verb(`asked: ${askSummary(args) || "…"}`, "ask");
      break;
    case "pr":
      sentence = verb(`pr ${argValue(args, "action")}`.trim(), "access pr");
      break;
    case "finish": {
      const outcome = argValue(args, "outcome");
      sentence = verb(outcome ? `finished (${outcome})` : "finished", "finish");
      break;
    }
    default: {
      const detail = describeToolArgs("", args) || "…";
      sentence = opts?.isError ? `failed to run ${tool} with ${detail}` : `${tool} called with ${detail}`;
      break;
    }
  }
  if (opts?.isError && opts.error) sentence = `${sentence}: ${opts.error}`;
  return sentence;
}

/** First non-empty line of a tool result, as a short failure reason. */
export function toolResultReason(event: TimelineEventLike): string | undefined {
  const result = (event as { result?: unknown }).result ?? (event as { error?: unknown }).error;
  let raw = "";
  if (typeof result === "string") raw = result;
  else if (Array.isArray(result)) {
    raw = result
      .map((block) => (block && typeof block === "object" && typeof (block as { text?: unknown }).text === "string" ? (block as { text: string }).text : ""))
      .filter(Boolean)
      .join("\n");
  } else if (result && typeof result === "object") {
    const content = (result as { content?: unknown }).content;
    if (Array.isArray(content)) {
      raw = content
        .map((block) => (block && typeof block === "object" && typeof (block as { text?: unknown }).text === "string" ? (block as { text: string }).text : ""))
        .filter(Boolean)
        .join("\n");
    } else if (typeof (result as { text?: unknown }).text === "string") {
      raw = (result as { text: string }).text;
    } else {
      raw = JSON.stringify(result);
    }
  }
  const plain = raw.replace(/\u001b\[[0-9;]*m/g, "").trim();
  const line = plain.split("\n").map((l) => l.trim()).find((l) => l.length > 0);
  return line ? line.slice(0, 90) : undefined;
}

/**
 * Clip one argument value for the key: value body: strings flatten to a
 * single line (long ones keep a size note), arrays and objects preview the
 * first entries with a count. Returns undefined for empty or absent values
 * so the line is skipped entirely.
 */
export function bodyClip(value: unknown): string | undefined {
  if (typeof value === "string") {
    const flat = value.replace(/\s+/g, " ").trim();
    if (!flat) return undefined;
    if (flat.length <= 120) return flat;
    const note = value.includes("\n") ? `${value.split("\n").length} lines · ${value.length} chars` : `${value.length} chars`;
    return `${flat.slice(0, 120)}… (${note})`;
  }
  if (typeof value === "number") return Number.isFinite(value) ? String(value) : undefined;
  if (typeof value === "boolean") return String(value);
  if (Array.isArray(value)) {
    if (value.length === 0) return "empty";
    const head = value.slice(0, 3).map((item) => bodyClip(item) ?? "…").join(", ");
    return value.length > 3 ? `${head} … (${value.length} items)` : head;
  }
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>);
    if (entries.length === 0) return "empty";
    const head = entries.slice(0, 3).map(([key, val]) => `${key}=${bodyClip(val) ?? "…"}`).join(", ");
    return entries.length > 3 ? `${head} … (${entries.length} keys)` : head;
  }
  return undefined;
}

/**
 * Multi-line human rendering of full tool args for the expanded run-detail
 * body: one `key: value` line per argument, ordered by the same per-tool
 * knowledge describeToolArgs uses. Long values carry a size note instead of
 * flooding the screen; unknown tools get a compact pass over every key.
 * Never a raw JSON blob — the run-detail screen expands args through this
 * instead of JSON.stringify.
 */
export function describeToolBody(tool: string, args: Record<string, unknown> | null | undefined): string[] {
  if (!args || typeof args !== "object") return [];
  const lines: string[] = [];
  const add = (key: string, value: unknown): void => {
    const rendered = bodyClip(value);
    if (rendered !== undefined) lines.push(`${key}: ${rendered}`);
  };
  switch (tool) {
    case "read":
      add("path", args.path);
      add("symbol", args.symbol);
      if (Array.isArray(args.symbols)) add("symbols", args.symbols.map(String).join(", "));
      add("section", args.section);
      if (args.offset !== undefined || args.limit !== undefined) {
        add("range", `${typeof args.offset === "number" ? args.offset : 1}…${args.limit ?? "end"}`);
      }
      add("around", args.around);
      if (args.regex) add("regex", args.regex);
      break;
    case "write":
      add("path", args.path);
      add("content", args.content);
      break;
    case "edit":
      if (Array.isArray(args.files)) {
        add("files", args.files.map((f: Record<string, unknown>) => typeof f.path === "string" ? f.path : "?").join(", "));
        add("totalHunks", args.files.reduce((n: number, f: Record<string, unknown>) => n + (Array.isArray(f.edits) ? f.edits.length : (f.oldString !== undefined ? 1 : 0)), 0));
      } else {
        add("path", args.path);
        if (args.replaceAll) add("replaceAll", true);
        if (Array.isArray(args.edits)) add("hunks", args.edits.length);
        else {
          add("oldString", args.oldString);
          add("newString", args.newString);
        }
      }
      break;
    case "inspect":
      if (Array.isArray(args.files)) {
        add("files", args.files.map((f: Record<string, unknown>) => typeof f.path === "string" ? f.path : "?").join(", "));
      } else {
        add("query", args.query);
        add("path", args.path);
        add("symbol", args.symbol);
        add("section", args.section);
        add("detail", args.detail);
        if (args.offset !== undefined || args.limit !== undefined) {
          add("range", `${typeof args.offset === "number" ? args.offset : 1}…${args.limit ?? "end"}`);
        }
        add("around", args.around);
        if (args.regex) add("regex", args.regex);
      }
      break;
    case "map":
      add("action", args.action ?? "overview");
      add("pattern", args.pattern);
      add("path", args.path);
      add("detail", args.detail);
      break;
    case "search":
      add("pattern", args.pattern);
      add("mode", args.mode);
      add("path", args.path);
      if (args.regex) add("regex", args.regex);
      break;
    case "command":
      add("action", args.action ?? "run");
      add("name", args.name);
      add("args", args.args);
      break;
    case "context":
      add("action", args.action);
      add("text", args.text);
      add("kind", args.kind);
      add("id", args.id ?? args.target);
      break;
    case "ask":
      if (Array.isArray(args.questions)) {
        args.questions.forEach((entry, index) => {
          if (entry && typeof entry === "object") add(`q${index + 1}`, (entry as Record<string, unknown>).question);
        });
      } else {
        add("question", args.question);
      }
      add("options", args.options);
      add("why", args.why);
      break;
    case "artifact":
      add("action", args.action);
      add("name", args.name);
      add("kind", args.kind);
      break;
    case "skill":
      add("action", args.action);
      add("name", args.name);
      break;
    case "pr":
      add("action", args.action);
      if (typeof args.number === "number") add("number", `#${args.number}`);
      add("title", args.title);
      break;
    default: {
      // Compact pretty-print over every key, priority keys first so the
      // useful ones lead (same order describeToolArgs prefers).
      const priority = ["path", "name", "pattern", "query", "question", "command", "action", "target", "ref", "anchor", "file"];
      const keys = Object.keys(args);
      for (const key of [...keys.filter((k) => priority.includes(k)), ...keys.filter((k) => !priority.includes(k))]) {
        add(key, args[key]);
      }
      break;
    }
  }
  return lines;
}

/** One-line, ANSI-free description for the overview activity tail and CLI. */
export function describeTimelineEvent(event: TimelineEventLike): string {
  const type = String(event.type ?? "event");
  switch (type) {
    case "run_start":
      return `a ${text(event.agent)} run started${event.mode ? ` in ${text(event.mode)} mode` : ""}`;
    case "agent_config":
      return "the agent configuration was applied to this run";
    case "context_assembled":
      return `the context was assembled from ${num(event.chars)} characters`;
    case "model_select":
      return event.error
        ? `selecting a model failed with: ${text(event.error)}`
        : `the model ${text(event.key)} was selected for this attempt`;
    case "model_request":
      return `a request ${num(event.messages)} messages long was sent with ${num(event.chars)} characters of input`;
    case "model_call_end": {
      const usage = (event.usage ?? {}) as { totalTokens?: unknown };
      return `the ${text(event.provider)} model call returned with reason ${text(event.stopReason)} after ${num(usage.totalTokens)} tokens`;
    }
    case "tool_call_start": {
      const args = (event.args ?? (event as { call?: { args?: unknown } }).call?.args) as Record<string, unknown> | undefined;
      return describeToolSentence(text(event.tool), args);
    }
    case "tool_call":
      return describeToolSentence(text(event.tool), (event.args ?? (event as { call?: { args?: unknown } }).call?.args) as Record<string, unknown> | undefined, {
        isError: !!event.isError,
        error: event.isError ? toolResultReason(event) : undefined,
      });
    case "gates": {
      const results = Array.isArray(event.results)
        ? (event.results as Array<{ passed?: boolean; command?: string; warning?: string }>)
        : [];
      const warnings = results
        .map((gate) => (typeof gate.warning === "string" ? gate.warning : ""))
        .filter(Boolean);
      const failed = results.filter((gate) => gate.passed !== true);
      const names = results.map((gate) => text(gate.command)).filter(Boolean);
      if (event.passed) {
        const passed = names.length > 0 ? `: ${names.join(", ")}` : "";
        const warn = warnings.length > 0 ? ` — ${warnings.join("; ")}` : "";
        return `gates passed${passed}${warn}`;
      }
      const failedNames = failed.map((gate) => text(gate.command)).filter(Boolean);
      return failedNames.length > 0
        ? `gates failed: ${failedNames.join(", ")}`
        : "gates failed";
    }
    case "commit_created":
      return `the commit ${text(event.sha).slice(0, 8)} was created`;
    case "branch_pushed":
      return event.pushed === false
        ? `the branch ${text(event.branch)} failed to push`
        : `the branch ${text(event.branch)} was pushed`;
    case "merge_started":
      return `the merge of branch ${text(event.branch)} started`;
    case "merge_lock_wait":
      return "the merge is waiting for the merge lock";
    case "merge_locked":
      return `the merge held the lock for ${num(event.waitMs)}ms`;
    case "merge_step":
      return event.ok
        ? `the ${text(event.what)} step of the merge succeeded in ${num(event.durationMs)}ms`
        : `the ${text(event.what)} step of the merge failed after ${num(event.durationMs)}ms`;
    case "main_build_started":
      return "rebuilding the main branch started";
    case "main_build_finished":
      return event.ok
        ? `the main build succeeded in ${num(event.durationMs)}ms`
        : `the main build failed after ${num(event.durationMs)}ms`;
    case "merge_completed":
      return `the merge of branch ${text(event.branch)} completed`;
    case "merge_failed":
      return `the merge failed${event.detail ? `: ${text(event.detail)}` : ""}`;
    case "branch_merged":
      return `the branch ${text(event.branch)} was merged`;
    case "error_classified":
      return `an error of kind ${text(event.kind)} was classified${event.message ? `: ${text(event.message)}` : ""}`;
    case "malformed_tool_call":
      return `the ${text(event.model)} model produced a malformed tool call`;
    case "retry":
      return `the run retried after ${text(event.failedModel)} failed`;
    case "control":
      return `the run received the ${text(event.action)} control action`;
    case "run_end":
      return `run ended · ${text(event.status)}`;
    case "run_summary":
      return `the person-written summary for this run${event.stopReason ? `, recorded as ${text(event.stopReason)}` : ""} is below`;
    case "turn_cap":
      return `the run stopped because it reached its limit of ${num(event.turns)} turns`;
    case "budget_exhausted":
      return `the run stopped because it used its full ${num(event.totalTokens)}-token budget`;
    case "loop_blocked":
      return event.reason === "no-progress"
        ? "the loop stopped because the run made no progress"
        : event.reason === "next-required"
          ? "the loop stopped because the run recorded no next action"
          : event.reason === "plan-required"
            ? "the loop stopped because the run recorded no build plan"
            : `the loop stopped because the ${text(event.tool)} tool blocked`;
    case "child_spawned":
      return "a child run was spawned to handle part of the work";
    case "child_completed":
      return "the child run finished and handed its result back";
    case "build_outcome":
      return `the build ended with outcome ${text(event.outcome)}`;
    default:
      return `the ${type} event occurred`;
  }
}

/**
 * Time a run may sit in the "created"/"starting" state before the run-details
 * page treats it as a stuck handoff (worktree, supervisor, or orchestrator).
 * The CLI normally transitions to `run_started` within seconds; 45s is a safe
 * window for slow worktree creation on large repositories.
 */
export const RUN_START_TIMEOUT_MS = 45_000;

/** What an active run is currently waiting on, for the run-details header. */
export interface WaitingState {
  kind: "model" | "tool" | "process" | "child" | "input" | "paused" | "starting" | "working" | "failed";
  /** Human noun: "model p/m", "tool search …", "process …", "working", … */
  label: string;
  /** ISO timestamp the wait started (the causing event, or last activity). */
  since: string;
  /** True when stream deltas arrived after the open request (tokens flowing). */
  streaming?: boolean;
}

const TERMINAL_RUN_STATUSES = new Set(["completed", "blocked", "failed", "cancelled"]);

function eventTime(value: unknown): string {
  return typeof value === "string" && value.length > 0 ? value : "";
}

/**
 * Derive what a run is waiting on from its status and event stream.
 *
 * Open markers win: the most recent uncompleted `model_request`,
 * `tool_call_start`, `process_started`, or `child_spawned` names the wait.
 * With no open marker a running run is still busy between steps
 * (`working`); terminal runs return null. Pass `hasPendingQuestion` from the
 * TUI's inbox check so an unanswered `ask` reads as waiting on the human.
 */
export function waitingForRun(
  summary: { status?: unknown; lastActivityAt?: unknown },
  events: readonly TimelineEventLike[],
  opts?: { hasPendingQuestion?: boolean },
): WaitingState | null {
  const status = String(summary.status ?? "");
  if (TERMINAL_RUN_STATUSES.has(status)) return null;
  const fallbackSince =
    eventTime(summary.lastActivityAt) ||
    eventTime(events.length > 0 ? events[events.length - 1]?.t : "") ||
    new Date().toISOString();

  if (opts?.hasPendingQuestion || status === "awaiting_input") {
    let since = "";
    for (let i = events.length - 1; i >= 0; i -= 1) {
      if (String(events[i]?.type) === "question") {
        since = eventTime(events[i]?.t);
        break;
      }
    }
    return { kind: "input", label: "your answer", since: since || fallbackSince };
  }
  if (status === "paused" || status === "interrupted") {
    return { kind: "paused", label: status, since: fallbackSince };
  }

  // A start_failed event is the CLI's diagnostic anchor: the run requested a
  // start but the worktree / supervisor / handoff never completed. Surface it
  // immediately so a run stuck on the "waiting" page is actionable instead of
  // silently hanging, even before the status flush lands.
  for (let i = events.length - 1; i >= 0; i -= 1) {
    if (String(events[i]?.type) === "start_failed") {
      const msg = text((events[i] as { error?: unknown }).error);
      return {
        kind: "failed",
        label: msg ? `didn't start — ${msg}` : "didn't start",
        since: eventTime(events[i]?.t) || fallbackSince,
      };
    }
  }

  const completedTools = new Set<string>();
  const completedModels = new Set<string>();
  const exitedProcesses = new Set<string>();
  const completedChildren = new Set<string>();
  for (const event of events) {
    const type = String(event.type ?? "");
    if (type === "tool_call") {
      const id = event.toolCallId;
      if (typeof id === "string" && id) completedTools.add(id);
      else if (typeof id === "number") completedTools.add(String(id));
    } else if (type === "model_call_end") {
      const call = (event as { call?: unknown }).call;
      if (typeof call === "number" || typeof call === "string") completedModels.add(String(call));
    } else if (type === "process_exited" || type === "process_killed") {
      const id = (event as { processId?: unknown }).processId;
      if (typeof id === "string" && id) exitedProcesses.add(id);
      else if (typeof id === "number") exitedProcesses.add(String(id));
    } else if (type === "child_completed") {
      const id = (event as { childRunId?: unknown }).childRunId;
      if (typeof id === "string" && id) completedChildren.add(id);
    }
  }
  // Starts without an id still count as open when no completion of that
  // kind follows them.
  let toolCallAfter = false;
  const toolOpenFrom: boolean[] = new Array(events.length).fill(false);
  for (let i = events.length - 1; i >= 0; i -= 1) {
    if (String(events[i]?.type) === "tool_call") toolCallAfter = true;
    if (String(events[i]?.type) === "tool_call_start") toolOpenFrom[i] = !toolCallAfter;
  }

  const streamingCalls = new Set<string>();
  for (const event of events) {
    if (String(event.type ?? "") !== "model_delta") continue;
    const call = (event as { call?: unknown }).call;
    if (typeof call === "number" || typeof call === "string") {
      if (!completedModels.has(String(call))) streamingCalls.add(String(call));
    }
  }

  let open: { index: number; kind: WaitingState["kind"]; label: string; since: string; streaming?: boolean } | null = null;
  for (let i = 0; i < events.length; i += 1) {
    const event = events[i]!;
    const type = String(event.type ?? "");
    const t = eventTime(event.t) || fallbackSince;
    if (type === "tool_call_start") {
      const rawId = (event as { toolCallId?: unknown }).toolCallId;
      const id = typeof rawId === "string" ? rawId : typeof rawId === "number" ? String(rawId) : "";
      const isOpen = id ? !completedTools.has(id) : toolOpenFrom[i];
      if (!isOpen) continue;
      const tool = text(event.tool) || "tool";
      const args = (event.args ?? (event as { call?: { args?: unknown } }).call?.args) as Record<string, unknown> | undefined;
      const human = args ? describeToolArgs(tool, args) : "";
      const candidate = {
        index: i,
        kind: "tool" as const,
        label: human ? `tool ${tool} ${human}` : `tool ${tool}`,
        since: t,
      };
      if (!open || candidate.index > open.index) open = candidate;
    } else if (type === "model_request") {
      const call = (event as { call?: unknown }).call;
      const key = typeof call === "number" || typeof call === "string" ? String(call) : "";
      if (key && completedModels.has(key)) continue;
      const provider = text(event.provider);
      const model = text(event.model);
      const name = provider || model ? `${provider}${provider && model ? "/" : ""}${model}` : "model";
      const candidate = {
        index: i,
        kind: "model" as const,
        label: `model ${name}`,
        since: t,
        streaming: key ? streamingCalls.has(key) : undefined,
      };
      if (!open || candidate.index > open.index) open = candidate;
    } else if (type === "process_started") {
      const rawId = (event as { processId?: unknown }).processId;
      const id = typeof rawId === "string" ? rawId : typeof rawId === "number" ? String(rawId) : "";
      if (id && exitedProcesses.has(id)) continue;
      const name = text((event as { name?: unknown }).name) || (id ? `process ${id.slice(-8)}` : "process");
      const candidate = { index: i, kind: "process" as const, label: `process ${name}`, since: t };
      if (!open || candidate.index > open.index) open = candidate;
    } else if (type === "child_spawned") {
      const rawId = (event as { childRunId?: unknown }).childRunId;
      const id = typeof rawId === "string" ? rawId : "";
      if (id && completedChildren.has(id)) continue;
      const role = text((event as { role?: unknown }).role);
      const candidate = {
        index: i,
        kind: "child" as const,
        label: `child ${role ? `${role} ` : ""}${id ? id.slice(-8) : ""}`.trim(),
        since: t,
      };
      if (!open || candidate.index > open.index) open = candidate;
    }
  }
  if (open) return { kind: open.kind, label: open.label, since: open.since, streaming: open.streaming };

  if (events.length === 0 || status === "created") {
    // A run that has been in "created"/"starting" past the start window with
    // no run_started event has a stuck handoff (worktree, supervisor, or
    // orchestrator never advanced). Surface the timeout as actionable instead
    // of waiting forever.
    const stuck = !events.some((event) => String(event?.type) === "run_started");
    if (stuck && RUN_START_TIMEOUT_MS > 0 && Date.now() - Date.parse(fallbackSince) > RUN_START_TIMEOUT_MS) {
      return {
        kind: "failed",
        label: "didn't start in time — view logs / retry / cancel",
        since: fallbackSince,
      };
    }
    return { kind: "starting", label: "starting", since: fallbackSince };
  }
  let last: TimelineEventLike | null = null;
  for (let i = events.length - 1; i >= 0; i -= 1) {
    if (isTimelineEvent(events[i], true)) {
      last = events[i]!;
      break;
    }
  }
  const since = (last && eventTime(last.t)) || fallbackSince;
  return { kind: "working", label: "working", since };
}
