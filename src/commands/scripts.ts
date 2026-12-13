/**
 * machine_code — project scripts as runner-owned commands.
 *
 * `scripts/` is the command surface. A top-level script named `build.sh`
 * becomes `script:build`; `test.sh` becomes `script:test`; any custom name is
 * `script:<name>`. There is no project TOML and no manifest: the executable
 * file is the configuration. The first comment line is the description.
 *
 * Discovery is pinned to the root the caller passes — always the repository
 * HEAD root, never a run worktree. The worktree is agent-editable, so a
 * script written or edited there mid-run must never enter a command map or
 * execute this run (it takes effect next run, after merge); preapproved
 * repo-root scripts are the trusted surface. Specs therefore carry absolute
 * paths to the HEAD files. The spawn `cwd` is the caller's root: the
 * worktree for an engineer run (scripts that work relative to the tree
 * being built), the repo root for sudo and other untracked runs.
 *
 * Acceptance gates are NOT scripts: they are the repo-root Makefile targets
 * (`make:build`, `make:test`, … in the command registry), normalized from
 * legacy `script:build`/`script:test` acceptance names. Scripts are the
 * runnable surface — from the engineer's side, ways to do the job
 * faster: streamlined builds and code/asset generation in one call,
 * including creating a reusable script for a process likely to repeat;
 * sudo runs the operational one-offs the same way. Mutating roles
 * (engineer, sudo — the `code:write` holders) may run them through the
 * command tool with an argv vector; the dispatch gate in
 * `src/tools/index.ts` enforces that. Read-only roles are refused there.
 *
 * Scripts have no wall-clock timeout: generation work legitimately runs
 * for minutes. Foreground runs block until exit; `background: true`
 * starts the script detached and returns a process id to poll with the
 * `process:*` commands (`src/commands/processes.ts`).
 */
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { basename, extname, join, relative } from "node:path";
import type { CommandSpec } from "./registry.js";

const SCRIPT_EXTENSIONS = new Set([
  ".sh", ".bash", ".zsh", ".fish",
  ".py", ".js", ".mjs", ".cjs", ".ts",
  ".rb", ".php", ".pl", ".lua", ".r",
]);

/** No wall-clock timeout for scripts (0 = unbounded in runProc). */

interface Candidate {
  abs: string;
  rel: string;
  name: string;
  description: string;
  executable: boolean;
  ext: string;
}

function firstComment(abs: string): string {
  try {
    for (const line of readFileSync(abs, "utf8").split("\n").slice(0, 8)) {
      const match = /^\s*#\s*(.+?)\s*$/.exec(line);
      if (match && !/^!\/usr\/bin|^-\*-/.test(match[1]!)) return match[1]!.slice(0, 160);
    }
  } catch {
    // unreadable — no description
  }
  return "";
}

function discoverDir(root: string, dir: string): Candidate[] {
  const absDir = join(root, dir);
  if (!existsSync(absDir)) return [];
  let names: string[];
  try {
    names = readdirSync(absDir, { withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => entry.name)
      .sort();
  } catch {
    return [];
  }
  const out: Candidate[] = [];
  for (const name of names) {
    const abs = join(absDir, name);
    const ext = extname(name).toLowerCase();
    let executable = false;
    let size = 0;
    try {
      const stat = statSync(abs);
      executable = (stat.mode & 0o111) !== 0;
      size = stat.size;
    } catch {
      continue;
    }
    if (size === 0) continue;
    if (!executable && !SCRIPT_EXTENSIONS.has(ext)) continue;
    const command = basename(name, extname(name));
    if (!/^[a-z0-9][a-z0-9._-]*$/i.test(command)) continue;
    out.push({
      abs,
      rel: relative(root, abs).split("\\").join("/"),
      name: command,
      description: firstComment(abs) || `${command} script`,
      executable,
      ext,
    });
  }
  return out;
}

function invocation(candidate: Candidate): { binary: string; argv: string[] } {
  // Absolute paths: a spec must execute the file under `scriptsRoot` (the
  // HEAD repo root) even when the command runs with a different `cwd` —
  // gates spawn inside the run worktree, and a relative path there would
  // execute the worktree's agent-editable copy of the script.
  if (candidate.executable) return { binary: candidate.abs, argv: [] };
  if (candidate.ext === ".sh" || candidate.ext === ".bash" || candidate.ext === ".zsh") {
    return { binary: "bash", argv: [candidate.abs] };
  }
  if (candidate.ext === ".fish") return { binary: "fish", argv: [candidate.abs] };
  if (candidate.ext === ".py") return { binary: "python3", argv: [candidate.abs] };
  if (candidate.ext === ".js" || candidate.ext === ".mjs" || candidate.ext === ".cjs") {
    return { binary: "node", argv: [candidate.abs] };
  }
  if (candidate.ext === ".rb") return { binary: "ruby", argv: [candidate.abs] };
  if (candidate.ext === ".php") return { binary: "php", argv: [candidate.abs] };
  if (candidate.ext === ".pl") return { binary: "perl", argv: [candidate.abs] };
  if (candidate.ext === ".lua") return { binary: "lua", argv: [candidate.abs] };
  if (candidate.ext === ".r") return { binary: "Rscript", argv: [candidate.abs] };
  return { binary: candidate.abs, argv: [] };
}

/** Caller-supplied script arguments: an argv vector, never a shell string.
 * Each element reaches the script as one argv entry (no splitting, no
 * interpolation), so flags and paths with spaces survive intact. */
function scriptArgv(args: Record<string, unknown>): string[] {
  const raw = args.argv;
  if (raw === undefined) return [];
  if (typeof raw === "string") return raw === "" ? [] : [raw];
  if (!Array.isArray(raw)) throw new Error("argv must be an array of strings");
  return raw.map((value) => {
    if (typeof value !== "string") throw new Error("argv entries must be strings");
    return value;
  });
}

const SCRIPT_ARG_SCHEMA = {
  argv: {
    type: "string[]",
    description:
      "Arguments for the script as an argv array, e.g. {\"argv\":[\"session-name\",\"--voice\",\"claire\"]}. Omit for no arguments.",
  },
  background: {
    type: "boolean",
    description:
      "Start detached and return a process id immediately (for long generations). Poll with process:list/process:logs, block with process:wait. Omit/false to run in the foreground until exit.",
  },
};

function spec(candidate: Candidate): CommandSpec {
  const { binary, argv } = invocation(candidate);
  return {
    name: `script:${candidate.name}`,
    description: candidate.description,
    binary,
    args: (args) => [...argv, ...scriptArgv(args)],
    schema: SCRIPT_ARG_SCHEMA,
    readonly: false,
    timeoutMs: 0,
    backgroundable: true,
  };
}

function ambiguousSpec(name: string, candidates: Candidate[]): CommandSpec {
  const paths = candidates.map((candidate) => candidate.rel).join(", ");
  return {
    name: `script:${name}`,
    description: `ambiguous ${name} script`,
    binary: "true",
    args: () => [],
    schema: SCRIPT_ARG_SCHEMA,
    readonly: false,
    timeoutMs: 0,
    backgroundable: true,
    handler: async () => ({
      text: `ambiguous script:${name}: ${paths}. Keep one executable per command name.`,
      isError: true,
    }),
  };
}

/** Discover repo-root scripts first, then legacy `.machine_code/scripts`.
 * `root` must be the repository HEAD root, never a run worktree: specs pin
 * execution to files under `root`. */
export function scriptCommands(root: string): Map<string, CommandSpec> {
  const byName = new Map<string, Candidate[]>();
  const add = (candidate: Candidate): void => {
    const list = byName.get(candidate.name) ?? [];
    list.push(candidate);
    byName.set(candidate.name, list);
  };
  for (const candidate of discoverDir(root, "scripts")) add(candidate);
  for (const candidate of discoverDir(root, join(".machine_code", "scripts"))) {
    // Repo-root scripts win; the legacy tree fills only missing names.
    if (!byName.has(candidate.name)) add(candidate);
  }
  const out = new Map<string, CommandSpec>();
  for (const [name, candidates] of [...byName.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    if (candidates.length === 1) out.set(`script:${name}`, spec(candidates[0]!));
    else out.set(`script:${name}`, ambiguousSpec(name, candidates));
  }
  return out;
}
