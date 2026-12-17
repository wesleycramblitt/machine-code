/**
 * machine_code — project scripts as runner-owned commands.
 *
 * `scripts/` is the command surface. A top-level script named `build.sh`
 * becomes `script:build`; any custom name is `script:<name>`. The first
 * comment line is the description. Discovery also covers the legacy
 * `.machine_code/scripts` tree and anything granted Trust by
 * `allowed_scripts.toml` (a path anywhere on disk, or a named inline command).
 *
 * Scripts are untrusted by default. A script runs only when it is listed in
 * `.machine_code/allowed_scripts.toml` (Trust) or allowed for one run
 * (`ctx.scriptAllow`, the composer's "allow once"); everything else refuses
 * with a blocked message.
 *
 * Discovery is pinned to the root the caller passes — the repository HEAD
 * root, never a run worktree — because trust and blob identity are judged
 * against the committed tree. Execution follows the tree the run is working
 * in: the spawn `cwd` is the caller's root (the worktree for an engineer run,
 * the repo root for sudo and other untracked runs), and a repo script
 * executes the worktree's own copy, which must be byte-identical to the
 * committed blob. That keeps `$0`, `dirname "$0"`, and relative paths inside
 * the run tree instead of reaching back into the parent checkout. Scripts see
 * `MC_WORKTREE` (the run tree) and `MC_ROOT` (the main checkout).
 *
 * Acceptance gates are NOT scripts: they are the `gate:build`/`gate:test`
 * commands backed by gates.toml in the nested repo, normalized from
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
import { execFileSync } from "node:child_process";
import { basename, extname, isAbsolute, join, relative } from "node:path";
import type { CommandSpec } from "./registry.js";
import { readScriptsConfig, resolveScriptPath } from "../scripts-config.js";
import { runProc } from "../proc.js";
import { existsSync as exists } from "node:fs";

const SCRIPT_EXTENSIONS = new Set([
  ".sh", ".bash", ".zsh", ".ksh", ".fish", ".csh", ".tcsh",
  ".py", ".js", ".mjs", ".cjs", ".ts",
  ".rb", ".php", ".pl", ".lua", ".r",
]);

/** No wall-clock timeout for scripts (0 = unbounded in runProc). */

interface Candidate {
  abs: string;
  /** Repo-relative path; empty for scripts that live outside the repo. */
  rel: string;
  name: string;
  description: string;
  executable: boolean;
  ext: string;
  /** Inline shell text (allowed_scripts.toml `command` entries). */
  command?: string;
  /** Listed in allowed_scripts.toml: Trust without asking. */
  trusted: boolean;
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
      trusted: false,
    });
  }
  return out;
}

function invocation(candidate: Candidate, file = candidate.abs): { binary: string; argv: string[] } {
  if (candidate.executable) return { binary: file, argv: [] };
  if (candidate.ext === ".sh" || candidate.ext === ".bash" || candidate.ext === ".zsh" || candidate.ext === ".ksh") {
    return { binary: "bash", argv: [file] };
  }
  if (candidate.ext === ".fish") return { binary: "fish", argv: [file] };
  if (candidate.ext === ".csh" || candidate.ext === ".tcsh") return { binary: "csh", argv: [file] };
  if (candidate.ext === ".py") return { binary: "python3", argv: [file] };
  if (candidate.ext === ".js" || candidate.ext === ".mjs" || candidate.ext === ".cjs") {
    return { binary: "node", argv: [file] };
  }
  if (candidate.ext === ".rb") return { binary: "ruby", argv: [file] };
  if (candidate.ext === ".php") return { binary: "php", argv: [file] };
  if (candidate.ext === ".pl") return { binary: "perl", argv: [file] };
  if (candidate.ext === ".lua") return { binary: "lua", argv: [file] };
  if (candidate.ext === ".r") return { binary: "Rscript", argv: [file] };
  return { binary: file, argv: [] };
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

/** `git rev-parse HEAD:<path>` — the trusted blob for a repo file, or null. */
function headBlob(repoRoot: string, rel: string): string | null {
  try {
    return execFileSync("git", ["-C", repoRoot, "rev-parse", `HEAD:${rel}`], {
      encoding: "utf8",
      timeout: 10_000,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim() || null;
  } catch {
    return null;
  }
}

/** `git hash-object <file>` — the working copy's blob, or null. */
function fileBlob(file: string): string | null {
  try {
    return execFileSync("git", ["hash-object", file], {
      encoding: "utf8",
      timeout: 10_000,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim() || null;
  } catch {
    return null;
  }
}

/**
 * Choose the file to execute for a repo script.
 *
 * A run executes the tree it is working in: cwd is the worktree, and the file
 * must come from that worktree too, or `$0`, `dirname "$0"`, and relative
 * paths would resolve back into the parent checkout and dirty it. The strict
 * rule that keeps this safe: the worktree file must be byte-identical to the
 * commit's blob. An uncommitted edit means "not part of this change yet" —
 * commit it first, then it runs.
 */
function executableFile(
  candidate: Candidate,
  repoRoot: string,
  workRoot: string,
): { file: string } | { error: string } {
  // External (allowed_scripts.toml path outside the repo): run it in place.
  if (!candidate.rel) return { file: candidate.abs };
  const workFile = join(workRoot, candidate.rel);
  if (workRoot === repoRoot) return { file: candidate.abs };
  if (!exists(workFile)) {
    // Path not present in this tree (e.g. a script added after the worktree
    // was created): the run must not reach back into the parent for it.
    return { error: `${candidate.rel} is missing from the run tree; commit it and start a new run` };
  }
  const head = headBlob(repoRoot, candidate.rel);
  const current = fileBlob(workFile);
  if (!head || !current || head !== current) {
    return {
      error:
        `${candidate.rel} differs from its committed version. Scripts run from the committed file: ` +
        `commit the change first (acceptance gates run it afterwards).`,
    };
  }
  return { file: workFile };
}

function spec(candidate: Candidate): CommandSpec {
  const hasBinary = !candidate.command;
  return {
    name: `script:${candidate.name}`,
    description: candidate.description,
    // Only used for `describe` and the non-handler path; execution goes
    // through the handler below so trust and the worktree rule apply.
    binary: hasBinary ? invocation(candidate).binary : "sh",
    args: (args) =>
      candidate.command
        ? ["-c", candidate.command, "script", ...scriptArgv(args)]
        : [...invocation(candidate).argv, ...scriptArgv(args)],
    schema: SCRIPT_ARG_SCHEMA,
    readonly: false,
    timeoutMs: 0,
    backgroundable: true,
    handler: async (args, ctx) => {
      const trusted = candidate.trusted || (ctx.scriptAllow ?? []).includes(candidate.name);
      if (!trusted) {
        return {
          text:
            `script:${candidate.name} is blocked. Scripts are untrusted until listed in ` +
            `.machine_code/allowed_scripts.toml (or allowed for a single run from the composer).`,
          isError: true,
        };
      }
      const repoRoot = ctx.repoRoot ?? ctx.root;
      const env = {
        MC_WORKTREE: ctx.root,
        MC_ROOT: repoRoot,
      };
      let binary: string;
      let argv: string[];
      if (candidate.command) {
        binary = "sh";
        argv = ["-c", candidate.command, "script", ...scriptArgv(args)];
      } else {
        const picked = executableFile(candidate, repoRoot, ctx.root);
        if ("error" in picked) return { text: `script:${candidate.name}: ${picked.error}`, isError: true };
        const inv = invocation(candidate, picked.file);
        binary = inv.binary;
        argv = [...inv.argv, ...scriptArgv(args)];
      }
      const name = `script:${candidate.name}`;
      if (args.background === true) {
        if (!ctx.processes) {
          return { text: `${name} background execution is unavailable in this context`, isError: true };
        }
        const started = await ctx.processes.start(binary, argv, {
          cwd: ctx.root,
          env,
          origin: "command",
          name,
        });
        return {
          text:
            `started ${name} as process ${started.processId} (status ${started.record.status}). ` +
            `Poll with process:list, read output with process:logs {id:"${started.processId}"}, ` +
            `and block until it finishes with process:wait {id:"${started.processId}"}.`,
          isError: false,
        };
      }
      const run = ctx.processes
        ? (await ctx.processes.run(binary, argv, { cwd: ctx.root, timeoutMs: 0, env, origin: "command", name })).result
        : await runProc(binary, argv, { cwd: ctx.root, timeoutMs: 0, env });
      const output = [run.stdout, run.stderr].filter(Boolean).join("\n").trim();
      if (run.outcome === "spawn-error") {
        return { text: output || `${name}: ${run.spawnError ?? "failed to start"}`, isError: true };
      }
      return { text: output || "(no output)", isError: run.code !== 0 };
    },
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

/** Discover repo-root scripts first, then legacy `.machine_code/scripts`,
 * then entries granted Trust by `allowed_scripts.toml` (which may point
 * anywhere on disk or define an inline command). `root` must be the
 * repository HEAD root, never a run worktree: trust and blob identity are
 * always judged against the committed tree. */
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
  for (const entry of readScriptsConfig(root).entries) {
    const external = entry.path ? resolveScriptPath(root, entry.path) : "";
    if (entry.command) {
      add({
        abs: "",
        rel: "",
        name: entry.name,
        description: entry.command.slice(0, 120),
        executable: false,
        ext: "",
        command: entry.command,
        trusted: true,
      });
      continue;
    }
    const rel = relative(root, external).split("\\").join("/");
    const inside = !rel.startsWith("..") && !isAbsolute(rel);
    if (inside) {
      // A trusted path that discovery already found: mark that candidate
      // trusted instead of adding a duplicate (which would read ambiguous).
      const existing = byName.get(entry.name)?.find((c) => c.rel === rel);
      if (existing) {
        existing.trusted = true;
        continue;
      }
    }
    add({
      abs: external,
      rel: inside ? rel : "",
      name: entry.name,
      description: firstComment(external) || `${entry.name} script`,
      executable: existsSync(external) ? (statSync(external).mode & 0o111) !== 0 : false,
      ext: extname(external).toLowerCase(),
      trusted: true,
    });
  }
  const out = new Map<string, CommandSpec>();
  for (const [name, candidates] of [...byName.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    if (candidates.length === 1) out.set(`script:${name}`, spec(candidates[0]!));
    else out.set(`script:${name}`, ambiguousSpec(name, candidates));
  }
  return out;
}
