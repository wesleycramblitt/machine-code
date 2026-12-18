/**
 * machine_code — the `runData` tool.
 *
 * A controlled, read-only window into past runs for architect and engineer
 * agents. It offers typed operations over one run directory: list recent
 * runs, read a run's summary, page its event stream (model calls, prompts,
 * gates, tool calls, nudges), page its transcript messages and state log, and
 * read its process records and logs. It reuses the existing run readers
 * (`listRuns`/`readRun`) and the cross-project lookup
 * (`listAllRuns`/`listProjects`), so nothing about run data is new here.
 *
 * The tool is read-only by construction: it only reads the run directory and
 * never creates, updates, or deletes anything, so reading history cannot
 * perturb the current run's state.
 *
 * The run directory itself stays opaque: the agent names an operation and a
 * run id, never a path. Every file read below is a fixed name inside the run
 * directory (a process log needs a validated `p-<digits>` id).
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Type, type Static } from "typebox";
import type { AgentTool, AgentToolResult } from "@earendil-works/pi-agent-core";
import type { ToolContext } from "./index.js";
import { layout, type Layout } from "../paths.js";
import { listAllRuns, listProjects, listRuns, readRun, type RunSummary } from "../state/runs.js";
import { capText, COMMAND_CAP_BYTES } from "./safety.js";

/** Home directory for cross-project lookup: read from env like layout(). */
function home(): string {
  return process.env.MACHINE_CODE_HOME ?? layout().home;
}

/** Capability guard for the `runData` tool. */
export const RUN_READ_CAPABILITY = "run:read";

const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 200;
/** Soft page target: keep one page readable. The hard cap is COMMAND_CAP_BYTES,
 *  and a single item bigger than this still comes through whole. */
const PAGE_BYTES = 64 * 1024;
/** Default per-string cap in a rendered record; `full: true` removes it. */
const FIELD_CAP = 2_000;

const RunDataParams = Type.Object({
  action: Type.Union(
    [
      Type.Literal("list"),
      Type.Literal("read"),
      Type.Literal("events"),
      Type.Literal("transcript"),
      Type.Literal("state"),
      Type.Literal("processes"),
      Type.Literal("process"),
      Type.Literal("context"),
    ],
    {
      description:
        "list recent runs; read one run's summary; events pages the event stream (model calls, prompts, gates, tool calls); transcript pages the saved conversation; state pages the state log; processes pages process records; process reads one process's logs (needs process id); context returns the assembled context sources.",
    },
  ),
  limit: Type.Optional(Type.Number({ description: "Max items for list or a page (1-200, default 20)." })),
  offset: Type.Optional(Type.Number({ description: "0-based item offset for a paged action (default 0)." })),
  id: Type.Optional(Type.String({ description: "Run id (unique suffix accepted). Required except for list." })),
  repo: Type.Optional(Type.String({ description: "Repo root to read runs from. Defaults to this project." })),
  types: Type.Optional(
    Type.String({ description: "Comma-separated event types for action events, e.g. model_call_end,gate_retry,tool_call." }),
  ),
  full: Type.Optional(
    Type.Boolean({ description: "Include long strings untruncated (default false: each string field is capped at 2000 chars)." }),
  ),
  process: Type.Optional(Type.String({ description: "Process id for action process, e.g. p-0001." })),
});

type RunDataAction = "list" | "read" | "events" | "transcript" | "state" | "processes" | "process" | "context";

function ok(text: string): AgentToolResult<undefined> {
  return { content: [{ type: "text", text }], details: undefined };
}

function fail(text: string): AgentToolResult<undefined> {
  return { content: [{ type: "text", text }], details: undefined, isError: true };
}

function oneLine(text: string, max = 120): string {
  const clean = text.replace(/\s+/g, " ").trim();
  return clean.length <= max ? clean : `${clean.slice(0, Math.max(0, max - 1))}…`;
}

const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const PROCESS_ID_RE = /^p-\d+$/;

/** Resolve the Layout to read runs from: the agent's own project by default,
 *  or a registered project when `repo` is given. Cross-project reads are
 *  confined to registered project roots, mirroring the TUI's repo resolution. */
function resolveLayout(ctx: ToolContext, repo: string | undefined): Layout | null {
  if (!repo || repo.trim() === "") return layout(ctx.repoRoot ?? ctx.root);
  const match = listProjects(home()).find((project) => project === repo.trim() || project.endsWith(repo.trim()));
  if (!match) return null;
  return layout(match);
}

/** Find a run by id: the target project first, else across all registered
 *  projects, accepting a unique id suffix. Mirrors run:show's findRun. */
function findRun(base: Layout, id: string): { layout: Layout; summary: RunSummary } | null {
  const local = readRun(base, id);
  if (local) return { layout: base, summary: local.summary };
  for (const project of listProjects(home())) {
    const rl = layout(project);
    const r = readRun(rl, id);
    if (r) return { layout: rl, summary: r.summary };
  }
  if (id.length >= 4) {
    const matches = listAllRuns(home()).filter((run) => run.id.endsWith(id) || run.id.includes(id));
    if (matches.length === 1) {
      const rl = layout(matches[0]!.repoRoot);
      const r = readRun(rl, matches[0]!.id);
      if (r) return { layout: rl, summary: r.summary };
    }
  }
  return null;
}

function listText(select: Layout, limit: number): string {
  // Prefer the current project's runs; fall back to all registered projects.
  let runs = listRuns(select);
  if (runs.length === 0 && listProjects(home()).length > 0) runs = listAllRuns(home());
  runs = runs.slice(0, limit);
  if (runs.length === 0) return "no runs";
  return runs
    .map((run) =>
      `${run.id} | ${run.agent} | ${run.status} | ${run.itemId ? `item ${run.itemId}` : "-"} | ${run.startedAt} | ${oneLine(run.request)}`,
    )
    .join("\n");
}

function readText(found: { layout: Layout; summary: RunSummary }): string {
  const s = found.summary;
  const record = readRun(found.layout, s.id);
  const events = record?.events ?? [];
  const head = [
    `id: ${s.id}`,
    `agent: ${s.agent}`,
    `status: ${s.status}`,
    `startedAt: ${s.startedAt}`,
    ...(s.itemId ? [`item: ${s.itemId}`] : []),
    `turns: ${s.turns}`,
    `modelCalls: ${s.modelCalls}`,
    ...(s.branch ? [`branch: ${s.branch}`] : []),
    `request: ${s.request}`,
    ...(s.summary ? [`summary: ${oneLine(s.summary, 240)}`] : []),
    ...(s.error ? [`error: ${s.error}`] : []),
  ].join("\n");
  const tail = events.slice(-25);
  const eventTail = tail.length > 0
    ? `\nevents (last ${tail.length} of ${events.length}; use action events for the full stream):\n${tail.map((event) => {
        const type = typeof event.type === "string" ? event.type : "?";
        const rest = { ...event } as Record<string, unknown>;
        delete rest.t;
        delete rest.type;
        return `${type} ${oneLine(JSON.stringify(rest), 160)}`;
      }).join("\n")}`
    : "";
  return capText(`${head}${eventTail}`, COMMAND_CAP_BYTES).text;
}

/** One run's directory: the found run id is validated, never a caller path. */
function runDir(select: Layout, id: string): string {
  return join(select.runsDir, id);
}

function pageSize(value: number | undefined): number {
  const n = Math.floor(Number(value));
  if (!Number.isFinite(n) || n < 1) return DEFAULT_LIMIT;
  return Math.min(MAX_LIMIT, n);
}

function pageOffset(value: number | undefined): number {
  const n = Math.floor(Number(value));
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function readJsonLines(file: string): unknown[] {
  if (!existsSync(file)) return [];
  const out: unknown[] = [];
  for (const line of readFileSync(file, "utf8").split("\n")) {
    if (!line.trim()) continue;
    try {
      out.push(JSON.parse(line));
    } catch {
      out.push(line);
    }
  }
  return out;
}

/** Cap every string in a record, so one prompt-sized field cannot hide the
 *  shape of the rest. `full` keeps the bytes. */
function capStrings(value: unknown, cap: number): unknown {
  if (typeof value === "string") {
    return value.length <= cap ? value : `${value.slice(0, cap)}…[+${value.length - cap} chars; full:true]`;
  }
  if (Array.isArray(value)) return value.map((entry) => capStrings(entry, cap));
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([key, entry]) => [key, capStrings(entry, cap)]),
    );
  }
  return value;
}

function header(label: string, total: number, offset: number, shown: number): string {
  if (total === 0) return `${label}: 0 total`;
  if (shown === 0) return `${label}: ${total} total, offset ${offset} is past the end`;
  const last = offset + shown - 1;
  const next = offset + shown < total ? `, next offset ${offset + shown}` : ", end";
  return `${label}: ${total} total, showing ${offset}-${last}${next}`;
}

/** Render items in order, stopping at the count or the soft byte target. The
 *  first item always goes in, even when it alone exceeds the target. */
function takePage(
  items: readonly unknown[],
  offset: number,
  limit: number,
  render: (item: unknown, index: number) => string,
): { lines: string[]; next: number } {
  const lines: string[] = [];
  let used = 0;
  for (let index = offset; index < items.length && lines.length < limit; index += 1) {
    const line = render(items[index], index);
    if (lines.length > 0 && used + line.length > PAGE_BYTES) break;
    lines.push(line);
    used += line.length + 1;
  }
  return { lines, next: offset + lines.length };
}

function eventsText(dir: string, offset: number, limit: number, types: string, full: boolean): string {
  const wanted = new Set(
    types
      .split(",")
      .map((entry) => entry.trim())
      .filter(Boolean),
  );
  const all = readJsonLines(join(dir, "events.jsonl"));
  const events = wanted.size === 0
    ? all
    : all.filter((event) => {
        const type = event && typeof event === "object" ? (event as Record<string, unknown>).type : undefined;
        return typeof type === "string" && wanted.has(type);
      });
  const { lines, next } = takePage(events, offset, limit, (event, index) => {
    const shown = full ? event : capStrings(event, FIELD_CAP);
    return `[${index}] ${JSON.stringify(shown)}`;
  });
  const typeNote = wanted.size > 0 ? ` matching ${[...wanted].join(",")}` : "";
  return capText(
    `${header(`events${typeNote}`, events.length, offset, lines.length)}\n${lines.join("\n")}`,
    COMMAND_CAP_BYTES,
  ).text;
}

function transcriptText(dir: string, offset: number, limit: number, full: boolean): string {
  const file = join(dir, "transcript.json");
  if (!existsSync(file)) return "no transcript saved for this run";
  let doc: Record<string, unknown>;
  try {
    doc = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
  } catch {
    return "transcript.json is unreadable";
  }
  const messages = Array.isArray(doc.messages) ? doc.messages : [];
  const head = [
    `savedAt: ${String(doc.savedAt ?? "?")}`,
    `agent: ${String(doc.agent ?? "?")}`,
    `request: ${oneLine(String(doc.request ?? ""), 240)}`,
  ].join("\n");
  const { lines } = takePage(messages, offset, limit, (message, index) => {
    const shown = full ? message : capStrings(message, FIELD_CAP);
    return `[${index}] ${JSON.stringify(shown)}`;
  });
  return capText(
    `${head}\n${header("messages", messages.length, offset, lines.length)}\n${lines.join("\n")}`,
    COMMAND_CAP_BYTES,
  ).text;
}

function stateText(dir: string, offset: number, limit: number, full: boolean): string {
  const all = readJsonLines(join(dir, "state.jsonl"));
  const { lines } = takePage(all, offset, limit, (entry, index) => {
    const shown = full ? entry : capStrings(entry, FIELD_CAP);
    return `[${index}] ${JSON.stringify(shown)}`;
  });
  if (all.length === 0) return "no state log for this run";
  return capText(
    `${header("state entries", all.length, offset, lines.length)}\n${lines.join("\n")}`,
    COMMAND_CAP_BYTES,
  ).text;
}

function processesText(dir: string, offset: number, limit: number, full: boolean): string {
  const all = readJsonLines(join(dir, "processes.jsonl"));
  const { lines } = takePage(all, offset, limit, (record, index) => {
    const shown = full ? record : capStrings(record, FIELD_CAP);
    return `[${index}] ${JSON.stringify(shown)}`;
  });
  if (all.length === 0) return "no process records for this run";
  return capText(
    `${header("process records", all.length, offset, lines.length)}\n${lines.join("\n")}`,
    COMMAND_CAP_BYTES,
  ).text;
}

function processLogText(dir: string, processId: string): string {
  if (!PROCESS_ID_RE.test(processId)) return `invalid process id: ${processId} (expected p-<digits>)`;
  const parts: string[] = [];
  for (const stream of ["stdout", "stderr"] as const) {
    const file = join(dir, "processes", `${processId}.${stream}.log`);
    if (!existsSync(file)) continue;
    const body = capText(readFileSync(file, "utf8"), COMMAND_CAP_BYTES).text;
    parts.push(`--- ${processId}.${stream} ---\n${body.trim() || "(empty)"}`);
  }
  if (parts.length === 0) return `no logs for process ${processId}`;
  return capText(parts.join("\n\n"), COMMAND_CAP_BYTES).text;
}

function contextText(dir: string, full: boolean): string {
  const file = join(dir, "context.json");
  if (!existsSync(file)) return "no context record for this run";
  try {
    const doc = JSON.parse(readFileSync(file, "utf8")) as unknown;
    return capText(JSON.stringify(full ? doc : capStrings(doc, FIELD_CAP), null, 2), COMMAND_CAP_BYTES).text;
  } catch {
    return "context.json is unreadable";
  }
}

export function runDataTool(ctx: ToolContext): AgentTool<typeof RunDataParams> {
  return {
    name: "runData",
    label: "runData",
    description:
      "Read past runs read-only. list: recent runs with summaries (id, agent, status, item, startedAt). " +
      "read: one run's summary and the tail of its events. " +
      "events: the full event stream, paged (offset/limit), filterable by comma-separated types; " +
      "model_request events carry the exact prompt and model_call_end the usage/text, so this is the analysis surface for calls, context and prompts. " +
      "transcript: the saved conversation messages, paged. state: the state log, paged. " +
      "processes: process records, paged. process: one process's stdout/stderr logs (pass process id). " +
      "context: the assembled context sources. Long strings are capped at 2000 chars unless full:true. " +
      "The run directory is otherwise opaque. Reading history never changes current state.",
    parameters: RunDataParams,
    async execute(_id, params: Static<typeof RunDataParams>) {
      try {
        if (!(ctx.capabilities ?? []).includes(RUN_READ_CAPABILITY)) {
          return fail(`runData requires the "${RUN_READ_CAPABILITY}" capability`);
        }
        const select = resolveLayout(ctx, params.repo);
        if (!select) return fail(`no registered project matching repo "${params.repo}"`);
        const action = params.action as RunDataAction;
        if (action === "list") {
          const limit = Math.max(1, Math.min(50, Math.floor(Number(params.limit) || 20)));
          return ok(listText(select, limit));
        }
        const id = params.id?.trim() ?? "";
        if (!id) return fail(`${action} requires a run id`);
        if (!ID_RE.test(id)) return fail(`invalid run id: ${id}`);
        const found = findRun(select, id);
        if (!found) return fail(`no run ${id}`);
        const dir = runDir(found.layout, found.summary.id);
        const offset = pageOffset(params.offset);
        const limit = pageSize(params.limit);
        const full = params.full === true;
        switch (action) {
          case "read":
            return ok(readText(found));
          case "events":
            return ok(eventsText(dir, offset, limit, params.types ?? "", full));
          case "transcript":
            return ok(transcriptText(dir, offset, limit, full));
          case "state":
            return ok(stateText(dir, offset, limit, full));
          case "processes":
            return ok(processesText(dir, offset, limit, full));
          case "process":
            return ok(processLogText(dir, (params.process ?? "").trim()));
          case "context":
            return ok(contextText(dir, full));
        }
      } catch (error) {
        return fail(error instanceof Error ? error.message : String(error));
      }
    },
  };
}
