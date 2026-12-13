/**
 * machine_code — background process commands.
 *
 * Repo scripts can run detached (`script:<name>` with `background: true`)
 * so long generations (voice renders, session builds, syncs) do not block
 * the turn or die at a wall-clock timeout. These commands are the model's
 * handle on them: list what is running, read the tail of its logs, block
 * until it exits, or kill it. State lives in the run's process registry
 * (written by the process supervisor); output lives in the per-process
 * log files the supervisor maintains.
 */
import { existsSync, readFileSync } from "node:fs";
import { capText, COMMAND_CAP_BYTES } from "../tools/safety.js";
import { pidAlive } from "../processes/reconcile.js";
import { terminateProcessRecord } from "../processes/supervisor.js";
import type { ProcessRecord } from "../processes/types.js";
import type { CommandRunResult, CommandSpec } from "./registry.js";

function asId(args: Record<string, unknown>): string | undefined {
  return typeof args.id === "string" && args.id.trim() ? args.id.trim() : undefined;
}

function asBoundedInt(value: unknown, fallback: number, min: number, max: number): number {
  const n = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(n)));
}

function findRecord(ctx: { processes?: import("../processes/supervisor.js").ProcessSupervisor }, id: string): ProcessRecord | undefined {
  return ctx.processes?.list().find((record) => record.id === id);
}

function isFinished(record: ProcessRecord): boolean {
  if (record.status !== "running") return true;
  // Orphaned record whose child already exited without the supervisor
  // seeing it (parent restarted): a dead pid is finished for our purposes.
  return record.pid !== undefined && !pidAlive(record.pid);
}

function tailText(path: string, lines: number): string {
  if (!existsSync(path)) return "";
  const all = readFileSync(path, "utf8").split("\n");
  return all.slice(-lines).join("\n");
}

function logsText(record: ProcessRecord, lines: number): string {
  const out = tailText(record.stdoutLog, lines);
  const err = tailText(record.stderrLog, lines);
  const parts: string[] = [];
  if (out.trim()) parts.push(`--- stdout (${record.stdoutLog}) ---\n${out}`);
  if (err.trim()) parts.push(`--- stderr (${record.stderrLog}) ---\n${err}`);
  return parts.join("\n") || "(no output yet)";
}

function describe(record: ProcessRecord): string {
  return [
    `${record.id} ${record.name} status=${record.status}`,
    `exit=${record.exitCode ?? "-"}${record.signal ? ` signal=${record.signal}` : ""}`,
    `started=${record.startedAt}${record.endedAt ? ` ended=${record.endedAt}` : ""}`,
    `argv=${JSON.stringify(record.argv)}`,
    record.error ? `error=${record.error}` : "",
  ]
    .filter(Boolean)
    .join(" ");
}

const NO_SUPERVISOR = {
  text: "process commands are unavailable in this context (no process supervisor)",
  isError: true,
};

export function processCommands(): CommandSpec[] {
  return [
    {
      name: "process:list",
      description:
        "List this run's processes (background scripts and supervised commands) with status and exit code. Read-only.",
      binary: "node",
      args: () => [],
      schema: {},
      readonly: true,
      timeoutMs: 15_000,
      handler: async (_args, ctx) => {
        if (!ctx.processes) return NO_SUPERVISOR;
        const records = ctx.processes.list();
        if (records.length === 0) return { text: "no processes yet", isError: false };
        return {
          text: capText(records.map(describe).join("\n"), COMMAND_CAP_BYTES).text,
          isError: false,
        };
      },
    },
    {
      name: "process:logs",
      description:
        "Read the tail of a process's stdout/stderr logs. Args: id (required), lines (default 100). Read-only.",
      binary: "node",
      args: () => [],
      schema: {
        id: { type: "string", required: true, description: "Process id from process:list or a background script start." },
        lines: { type: "number", description: "Tail lines per stream (default 100, max 1000)." },
      },
      readonly: true,
      timeoutMs: 15_000,
      handler: async (args, ctx) => {
        if (!ctx.processes) return NO_SUPERVISOR;
        const id = asId(args);
        if (!id) return { text: "process:logs requires id", isError: true };
        const record = findRecord(ctx, id);
        if (!record) return { text: `unknown process ${id}; process:list shows this run's processes`, isError: true };
        const lines = asBoundedInt(args.lines, 100, 1, 1000);
        return {
          text: `${describe(record)}\n${capText(logsText(record, lines), COMMAND_CAP_BYTES).text}`,
          isError: false,
        };
      },
    },
    {
      name: "process:wait",
      description:
        "Block until a background process exits (or timeoutMs elapses, default 300000, max 900000; 0 = check once), then return its status and log tail. Re-call to keep waiting — no wall-clock kill is applied to the process itself. Read-only.",
      binary: "node",
      args: () => [],
      schema: {
        id: { type: "string", required: true, description: "Process id from process:list or a background script start." },
        timeoutMs: { type: "number", description: "How long to block in this call (default 300000). The process keeps running past it." },
      },
      readonly: true,
      timeoutMs: 960_000,
      handler: async (args, ctx) => {
        if (!ctx.processes) return NO_SUPERVISOR;
        const id = asId(args);
        if (!id) return { text: "process:wait requires id", isError: true };
        const budget = args.timeoutMs === undefined
          ? 300_000
          : asBoundedInt(args.timeoutMs, 300_000, 0, 900_000);
        const deadline = Date.now() + budget;
        for (;;) {
          const record = findRecord(ctx, id);
          if (!record) return { text: `unknown process ${id}; process:list shows this run's processes`, isError: true };
          if (isFinished(record) || Date.now() >= deadline) {
            const tail = capText(logsText(record, 100), COMMAND_CAP_BYTES).text;
            const verdict = isFinished(record)
              ? `finished status=${record.status} exit=${record.exitCode ?? "-"}`
              : `still running after ${budget}ms; call process:wait again to keep waiting`;
            const result: CommandRunResult = {
              text: `${verdict}\n${describe(record)}\n${tail}`,
              isError: isFinished(record) && record.status !== "exited",
            };
            return result;
          }
          await new Promise((resolve) => setTimeout(resolve, 250));
        }
      },
    },
    {
      name: "process:kill",
      description:
        "Terminate a running background process (SIGTERM, then SIGKILL after a grace period). Args: id (required).",
      binary: "node",
      args: () => [],
      schema: {
        id: { type: "string", required: true, description: "Running process id from process:list." },
      },
      readonly: false,
      timeoutMs: 30_000,
      handler: async (args, ctx) => {
        if (!ctx.processes) return NO_SUPERVISOR;
        const id = asId(args);
        if (!id) return { text: "process:kill requires id", isError: true };
        const record = findRecord(ctx, id);
        if (!record) return { text: `unknown process ${id}; process:list shows this run's processes`, isError: true };
        if (record.status !== "running") {
          return { text: `${describe(record)} (not running; nothing killed)`, isError: false };
        }
        try {
          const outcome = await terminateProcessRecord(record);
          return { text: `killed ${id} (${outcome})`, isError: false };
        } catch (error) {
          return { text: `failed to kill ${id}: ${(error as Error).message}`, isError: true };
        }
      },
    },
  ];
}
