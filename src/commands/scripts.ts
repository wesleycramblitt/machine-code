/**
 * machine_code — project scripts as runner-owned commands.
 *
 * `scripts/` is the command surface. A top-level script named `build.sh`
 * becomes `script:build`; any custom name is `script:<name>`. The first
 * comment line is the description. Discovery also covers anything granted
 * Trust by `allowed_scripts.toml` (a path anywhere on disk, or a named inline
 * command).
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
 * acceptance commands. Scripts are the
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
import { appendFileSync, existsSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { basename, extname, isAbsolute, join, relative } from "node:path";
import type { CommandSpec } from "./registry.js";
import { readScriptsConfig, resolveScriptPath } from "../scripts-config.js";
import { runProc } from "../proc.js";
import { existsSync as exists } from "node:fs";
import { waitForAnswer } from "../state/question.js";
import { scheduleCommit } from "../meta-repo.js";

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
  /** Declared argv shape from allowed_scripts.toml, shown by describe. */
  usage?: string;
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
    schema: {
      ...SCRIPT_ARG_SCHEMA,
      // The repo declares the argv shape it accepts; describe surfaces it so
      // a call does not need a source read first.
      argv: candidate.usage
        ? { ...SCRIPT_ARG_SCHEMA.argv, description: `${SCRIPT_ARG_SCHEMA.argv.description} Declared usage: ${candidate.usage}.` }
        : SCRIPT_ARG_SCHEMA.argv,
    },
    readonly: false,
    timeoutMs: 0,
    backgroundable: true,
    handler: async (args, ctx) => {
      const trusted =
        candidate.trusted ||
        (ctx.scriptAllow ?? []).includes(candidate.name) ||
        runScriptGrants(ctx.runDir).has(candidate.name);
      if (!trusted) {
        return {
          text:
            `script:${candidate.name} is blocked. Scripts are untrusted until listed in ` +
            `.machine_code/allowed_scripts.toml (or allowed for a single run from the composer or an issue's allow: list). ` +
            `If this reusable command is necessary for the work, request it with ` +
            `command {action:"run", name:"core:script-request", args:{name:"${candidate.name}", why:"…"}}; never use that for routine shell steps.`,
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

/** Every script in the run's surface: repo-root `scripts/` files, then
 * entries granted Trust by `allowed_scripts.toml` (which may point anywhere
 * on disk or define an inline command). `root` must be the repository HEAD
 * root, never a run worktree: trust and blob identity are always judged
 * against the committed tree. */
function allCandidates(root: string): Candidate[] {
  const out = discoverDir(root, "scripts");
  for (const entry of readScriptsConfig(root).entries) {
    const external = entry.path ? resolveScriptPath(root, entry.path) : "";
    if (entry.command) {
      out.push({
        abs: "",
        rel: "",
        name: entry.name,
        description: entry.command.slice(0, 120),
        executable: false,
        ext: "",
        command: entry.command,
        ...(entry.usage ? { usage: entry.usage } : {}),
        trusted: true,
      });
      continue;
    }
    const rel = relative(root, external).split("\\").join("/");
    const inside = !rel.startsWith("..") && !isAbsolute(rel);
    if (inside) {
      // A trusted path that discovery already found: mark that candidate
      // trusted instead of adding a duplicate (which would read ambiguous).
      const existing = out.find((c) => c.name === entry.name && c.rel === rel);
      if (existing) {
        existing.trusted = true;
        if (entry.usage) existing.usage = entry.usage;
        continue;
      }
    }
    out.push({
      abs: external,
      rel: inside ? rel : "",
      name: entry.name,
      description: firstComment(external) || `${entry.name} script`,
      executable: existsSync(external) ? (statSync(external).mode & 0o111) !== 0 : false,
      ext: extname(external).toLowerCase(),
      ...(entry.usage ? { usage: entry.usage } : {}),
      trusted: true,
    });
  }
  return out;
}

/** Run-scoped script grants: approvals from script requests, stored in the
 * run dir so they survive a resume. One JSON entry per line. */
const RUN_GRANT_FILE = "script-allow.jsonl";

export function runScriptGrants(runDir: string | undefined): Set<string> {
  const names = new Set<string>();
  if (!runDir) return names;
  let text = "";
  try {
    text = readFileSync(join(runDir, RUN_GRANT_FILE), "utf8");
  } catch {
    return names;
  }
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try {
      const entry = JSON.parse(line) as { name?: unknown };
      if (typeof entry.name === "string" && entry.name) names.add(entry.name);
    } catch {
      // torn line: ignore
    }
  }
  return names;
}

function grantRunScript(runDir: string, name: string, source: "allow-once" | "trust"): void {
  appendFileSync(
    join(runDir, RUN_GRANT_FILE),
    JSON.stringify({ name, source, at: new Date().toISOString() }) + "\n",
    "utf8",
  );
}

/** Discover repo-root scripts, then entries granted Trust by
 * `allowed_scripts.toml`. `root` must be the repository HEAD root, never a
 * run worktree (see allCandidates). */
export function scriptCommands(root: string): Map<string, CommandSpec> {
  const byName = new Map<string, Candidate[]>();
  const add = (candidate: Candidate): void => {
    const list = byName.get(candidate.name) ?? [];
    list.push(candidate);
    byName.set(candidate.name, list);
  };
  for (const candidate of allCandidates(root)) add(candidate);
  const out = new Map<string, CommandSpec>();
  for (const [name, candidates] of [...byName.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    if (candidates.length === 1) out.set(`script:${name}`, spec(candidates[0]!));
    else out.set(`script:${name}`, ambiguousSpec(name, candidates));
  }
  return out;
}

/**
 * Ask the human to allow one untrusted script for this run (or to trust it in
 * allowed_scripts.toml). A request is never a grant by itself: the answer is
 * required, and it is written into the run dir so a resume keeps it. This is
 * deliberately the narrow path for a missing reusable command, not a way to
 * run routine shell work.
 */
export function requestSpec(root: string): CommandSpec {
  return {
    name: "core:script-request",
    description:
      "Request one script for this run (allow once) or permanent Trust. Only for a reusable command the work needs and allowed_scripts.toml is missing; never for routine shell steps.",
    binary: "fs",
    args: () => [],
    schema: {
      name: { type: "string", required: true, description: "Script name from the command index (the part after script:)." },
      why: { type: "string", description: "One sentence: why this script is necessary for the issue." },
    },
    readonly: false,
    timeoutMs: 0,
    handler: async (args, ctx) => {
      const name = typeof args.name === "string" ? args.name.trim() : "";
      const why = typeof args.why === "string" ? args.why.trim() : "";
      if (!/^[a-z0-9][a-z0-9._-]*$/i.test(name)) {
        return { text: "script-request requires name: a script name from the command index", isError: true };
      }
      const matches = allCandidates(root).filter((candidate) => candidate.name === name);
      if (matches.length === 0) {
        // A script written in this run's tree cannot run this run: the HEAD
        // version executes. Say so plainly instead of a bare "unknown".
        const inRunTree = discoverDir(ctx.root, "scripts").filter((candidate) => candidate.name === name);
        if (inRunTree.length > 0) {
          return {
            text:
              `script ${name} exists only in this run tree (${inRunTree.map((c) => c.rel).join(", ")}), not at HEAD. ` +
              `The HEAD version executes: commit it with your change and it runs next run. ` +
              `For this run, do the steps another way or report blocked.`,
            isError: true,
          };
        }
        return {
          text:
            `unknown script ${name}: nothing under scripts/ or allowed_scripts.toml at HEAD has that name. ` +
            `Create scripts/${name}.sh as part of the change (it runs next run after merge), or use an existing command.`,
          isError: true,
        };
      }
      if (matches.length > 1) {
        return {
          text: `ambiguous script ${name}: ${matches.map((c) => c.rel || c.abs).join(", ")}. Keep one executable per command name.`,
          isError: true,
        };
      }
      const candidate = matches[0]!;
      if (candidate.trusted || (ctx.scriptAllow ?? []).includes(name) || runScriptGrants(ctx.runDir).has(name)) {
        return {
          text: `script:${name} is already allowed; run it with command {action:"run", name:"script:${name}", args:{argv:[...]}}`,
          isError: false,
        };
      }
      if (!ctx.recorder || !ctx.runDir) {
        return {
          text: "script requests need a run context; record the need in your summary instead",
          isError: true,
        };
      }
      if (ctx.canAsk === false) {
        return {
          text: "this run has no human channel to approve scripts; record the need in your summary instead",
          isError: true,
        };
      }
      const options = ["Allow once for this run", "Trust in allowed_scripts.toml", "Deny"];
      const questionId = crypto.randomUUID();
      ctx.recorder.event("script_requested", { name, ...(why ? { why } : {}), options });
      ctx.recorder.setStatus("awaiting_input", "script_request");
      ctx.recorder.event("question", {
        questionId,
        text: `Allow script ${name}${why ? ` (${why})` : ""}?`,
        options,
      });
      let answerText = "";
      try {
        ctx.suspend?.();
        const answer = await waitForAnswer(ctx.runDir, questionId, ctx.signal);
        answerText = answer.text;
        ctx.recorder.event("answer", { questionId, text: answer.text, source: answer.source });
        ctx.recorder.setStatus("running", "script_request_answered");
      } catch (error) {
        ctx.recorder.setStatus("running", "script_request_aborted");
        return { text: `script request ended: ${(error as Error).message}`, isError: true };
      }
      const choice = answerText.trim().toLowerCase();
      const trust = choice.startsWith("trust");
      const allowOnce = trust || choice.startsWith("allow") || choice === "yes" || choice === "y";
      if (!allowOnce) {
        ctx.recorder.event("script_request_denied", { name });
        return { text: `the human denied script:${name}; do not retry it`, isError: true };
      }
      grantRunScript(ctx.runDir, name, trust ? "trust" : "allow-once");
      if (trust && candidate.rel) {
        // Persist Trust for future runs in the nested repo's config and commit
        // it. The run grant above already covers this run.
        const file = join(root, ".machine_code", "allowed_scripts.toml");
        const text = existsSync(file) ? readFileSync(file, "utf8") : "";
        const already = readScriptsConfig(root).entries.some((entry) => entry.name === name);
        if (!already) {
          const stanza = `${text.length > 0 && !text.endsWith("\n") ? "\n" : ""}[[script]]\npath = "${candidate.rel}"\n`;
          writeFileSync(file, text + stanza, "utf8");
          scheduleCommit(root, ["allowed_scripts.toml"], `Trust script ${name}`);
        }
      }
      ctx.recorder.event("script_allowed", { name, source: trust ? "trust" : "allow-once" });
      return {
        text: trust
          ? `script:${name} is trusted in allowed_scripts.toml and allowed for this run; run it now`
          : `script:${name} is allowed for this run only; run it now with command {action:"run", name:"script:${name}", args:{argv:[...]}}`,
        isError: false,
      };
    },
  };
}
