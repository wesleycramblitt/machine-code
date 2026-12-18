/**
 * machine_code — the nested per-project repo.
 *
 * Every project gets an independent git repo at `<repo>/.machine_code/`
 * (gitignored by the parent), paired with a sibling repo on GitHub named
 * `<parent-repo-name>_machine_code`. Issues, mounts.toml, gates.toml and
 * allowed_scripts.toml are tracked there. Everything under `local/`
 * (runs, cache, worktrees, orchestration state) is ignored.
 *
 * This module owns:
 *   - bootstrap: find/create the sibling repo, init locally, write the
 *     .gitignore and template configs, push an initial commit.
 *   - `surgicalCommit`: stage only named paths, pull --rebase, commit, push.
 *     No worktrees: the nested repo is edited in place so a human can edit a
 *     config file next to an agent without a dirty worktree in the way.
 *
 * All failures are captured as a `state`, never thrown: bootstrap is
 * best-effort and must never block startup or a TUI frame.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync, cpSync, mkdtempSync, rmSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import type { Layout } from "./paths.js";
import { runProc, type ProcResult } from "./proc.js";

/** Tracking state of the nested repo. */
export type MetaRepoState = "synced" | "local" | "unavailable";

export interface MetaRepoInfo {
  /** Absolute path of the nested repo (layout.repoDir). */
  dir: string;
  /** Derived sibling repo name, e.g. CAPARSDev_machine_code. */
  name: string | null;
  /** GitHub owner used for the sibling repo. */
  owner: string | null;
  /** Remote URL, or null when there is no remote. */
  remote: string | null;
  /** `.machine_code/.git` exists. */
  initialized: boolean;
  state: MetaRepoState;
  /** Short human reason when state is not synced. */
  reason?: string;
}

interface Marker {
  name: string;
  owner: string;
  remote: string;
  state: MetaRepoState;
  at: number;
}

const MARKER_NAME = "meta-repo.json";
const IGNORE_BODY = [
  "# Local/generated state — never tracked in this repo.",
  "# Runs, cache, worktrees and orchestration all live under local/.",
  "local/",
  "",
].join("\n");

/** Commented starter config written only when the file is missing. */
const TEMPLATES: Record<string, string> = {
  "gates.toml": [
    "# Runner-owned acceptance gates. Values are shell text, run with `sh -c`",
    "# from the parent repo root. Missing keys skip with a warning at gating.",
    "[gates]",
    "# build = \"\"",
    "# test = \"\"",
    "",
  ].join("\n"),
  "mounts.toml": [
    "# Read-only external sources, referenced in context as external/<name>/…",
    "# Relative sources resolve against the parent repo root.",
    "# [[mount]]",
    '# name = "example"',
    '# source = "../some-sibling-repo"',
    '# description = "what this mount is for"',
    "",
  ].join("\n"),
  "allowed_scripts.toml": [
    "# Shell scripts and commands the runner may execute (Trust is manual).",
    "# Path entries take their name from the file; inline commands need `name`.",
    "# [[script]]",
    '# name = "sync"',
    '# path = "scripts/sync.sh"',
    "# [[script]]",
    '# name = "quick-build"',
    '# command = "make -j4"',
    "#",
    "# Optional usage documents the argv shape for agents (`command describe`):",
    "# usage = \"<target> [--voice <name>]\"",
    "",
  ].join("\n"),
  "RULES.md": [
    "# Repository rules",
    "",
    "Repo-specific conventions for every agent run in this repository.",
    "Rules are advisory instructions injected into the system prompt;",
    "script trust, gates, capabilities, and allowed paths are enforced by the harness.",
    "",
    "## Conventions",
    "",
    "- (example) Use the existing helpers in `src/`; do not add new utility libraries.",
    "",
    "## Scripts",
    "",
    "- (example) Run `script:gen` after changing a generated asset; commit it first.",
    "",
    "## Do not",
    "",
    "- (example) Do not edit generated files under `dist/` by hand.",
    "",
  ].join("\n"),
};

function markerPath(layout: Layout): string {
  return join(layout.localDir, MARKER_NAME);
}

function readMarker(layout: Layout): Marker | null {
  try {
    return JSON.parse(readFileSync(markerPath(layout), "utf8")) as Marker;
  } catch {
    return null;
  }
}

function writeMarker(layout: Layout, marker: Marker): void {
  try {
    mkdirSync(layout.localDir, { recursive: true });
    writeFileSync(markerPath(layout), JSON.stringify(marker, null, 2), "utf8");
  } catch {
    // Best-effort: a missing marker only costs a re-check next startup.
  }
}

async function git(cwd: string, args: string[]): Promise<ProcResult> {
  return runProc("git", args, { cwd, timeoutMs: 60_000 });
}

async function gh(args: string[]): Promise<ProcResult> {
  return runProc("gh", args, { cwd: process.cwd(), timeoutMs: 30_000 });
}

/** Last path segment of an origin URL, with a trailing `.git` removed. */
export function parentRepoName(repoRoot: string): string | null {
  const result = runProcSyncOrigin(repoRoot);
  if (!result) return null;
  const clean = result.replace(/\/+$/, "").replace(/\.git$/, "");
  const name = clean.slice(clean.lastIndexOf("/") + 1);
  return name.length > 0 ? name : null;
}

// `runProc` is async; startup/derive is sync and this one read is tiny.
function runProcSyncOrigin(repoRoot: string): string | null {
  try {
    // Local, no network: read the configured origin directly.
    return String(execFileSync("git", ["-C", repoRoot, "remote", "get-url", "origin"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    })).trim();
  } catch {
    return null;
  }
}

/** gh login for the sibling repo owner (null when gh is absent/unauthed). */
export async function ghOwner(): Promise<string | null> {
  const result = await gh(["api", "user", "--jq", ".login"]);
  if (result.code !== 0) return null;
  const owner = result.stdout.trim();
  return owner.length > 0 ? owner : null;
}

/** Local-only view of the nested repo: no network, safe for render paths. */
export function metaRepoInfo(layout: Layout): MetaRepoInfo {
  const initialized = existsSync(join(layout.repoDir, ".git"));
  const marker = readMarker(layout);
  if (marker) {
    return {
      dir: layout.repoDir,
      name: marker.name,
      owner: marker.owner,
      remote: marker.remote,
      initialized,
      state: initialized ? marker.state : "unavailable",
      ...(initialized ? {} : { reason: "nested repo is missing" }),
    };
  }
  const name = parentRepoName(layout.repoRoot);
  return {
    dir: layout.repoDir,
    name,
    owner: null,
    remote: null,
    initialized,
    state: initialized ? "local" : "unavailable",
    ...(initialized ? {} : { reason: "not initialized" }),
  };
}

/**
 * The parent repo must ignore `.machine_code/`: issues, config and local state
 * all belong to the nested repo. Written before any nested commit so a first
 * push can never pick up cache or worktrees.
 */
export function ensureParentIgnore(repoRoot: string): void {
  const file = join(repoRoot, ".gitignore");
  let text = "";
  try {
    if (existsSync(file)) text = readFileSync(file, "utf8");
  } catch {
    text = "";
  }
  const has = text.split("\n").some((line) => line.trim() === ".machine_code/");
  if (has) return;
  try {
    writeFileSync(file, `${text.replace(/\n*$/, "\n")}.machine_code/\n`, "utf8");
  } catch {
    // Best-effort; a missing rule does not block the nested repo.
  }
}

function writeTemplates(layout: Layout): void {
  // The ignore file must exist before any `git add`, or the local cache and
  // worktrees get swept into the first commit.
  writeFileSync(join(layout.repoDir, ".gitignore"), IGNORE_BODY, "utf8");
  for (const [name, body] of Object.entries(TEMPLATES)) {
    const path = join(layout.repoDir, name);
    if (!existsSync(path)) writeFileSync(path, body, "utf8");
  }
}

/** Adopt an existing remote repo, preserving the local/ tree. */
async function adoptRemote(layout: Layout, remote: string): Promise<boolean> {
  const temp = mkdtempSync(join(tmpdir(), "mc-meta-"));
  try {
    const cloned = await git(temp, ["clone", "--depth", "1", remote, "."]);
    if (cloned.code !== 0) return false;
    mkdirSync(layout.repoDir, { recursive: true });
    for (const entry of readdirSync(temp)) {
      if (entry === "local") continue;
      cpSync(join(temp, entry), join(layout.repoDir, entry), { recursive: true, force: true });
    }
    return true;
  } catch {
    return false;
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

/** Initialize a fresh nested repo and point it at the sibling on GitHub. */
async function initLocal(layout: Layout, remote: string): Promise<boolean> {
  try {
    mkdirSync(layout.repoDir, { recursive: true });
    const init = await git(layout.repoDir, ["init", "-b", "main"]);
    if (init.code !== 0) return false;
    const addRemote = await git(layout.repoDir, ["remote", "add", "origin", remote]);
    return addRemote.code === 0;
  } catch {
    return false;
  }
}

/**
 * Ensure `<repo>/.machine_code/` is a git repo paired with
 * `<parent>_machine_code` on GitHub. Best-effort: always returns an info
 * object, never throws. `offline` skips the network entirely; `pull` decides
 * whether an already-synced repo fetches first (only commands that read or
 * write issues need it — a status listing must not wait on the network).
 */
export async function ensureMetaRepo(
  layout: Layout,
  options: { offline?: boolean; pull?: boolean } = {},
): Promise<MetaRepoInfo> {
  const { offline = false, pull = true } = options;
  ensureParentIgnore(layout.repoRoot);
  const current = metaRepoInfo(layout);
  if (current.initialized && current.state === "synced") {
    // Event-driven sync while we are here: startup and any command that
    // bootstraps may pick up issues/config another machine pushed.
    if (pull && !offline) await metaRepoPull(layout);
    return current;
  }

  const name = parentRepoName(layout.repoRoot);
  if (!name) {
    return { ...current, state: "local", reason: "no origin remote; local only" };
  }
  if (offline) {
    return { ...current, name, state: "local", reason: "offline; local only" };
  }

  const owner = await ghOwner();
  if (!owner) {
    return { ...current, name, state: "local", reason: "gh unavailable; local only" };
  }
  const sibling = `${name}_machine_code`;
  const full = `${owner}/${sibling}`;
  const remote = `https://github.com/${full}.git`;

  const view = await gh(["repo", "view", full, "--json", "nameWithOwner"]);
  if (view.code === 0) {
    if (!current.initialized) {
      const adopted = await adoptRemote(layout, remote);
      if (!adopted) {
        return { ...current, name, owner, remote, state: "unavailable", reason: "clone failed" };
      }
    }
  } else {
    if (!current.initialized) {
      const initialized = await initLocal(layout, remote);
      if (!initialized) {
        return { ...current, name, owner, remote, state: "unavailable", reason: "git init failed" };
      }
    }
    const created = await gh(["repo", "create", full, "--private", "--confirm"]);
    if (created.code !== 0) {
      // A create failure (e.g. the repo appeared between view and create) is
      // not fatal: keep the local repo and let the next push sort it out.
      writeTemplates(layout);
      await initialCommit(layout); // local commit; push will ride along later
      const marker: Marker = { name: sibling, owner, remote, state: "local", at: Date.now() };
      writeMarker(layout, marker);
      return { ...metaRepoInfo(layout), name: sibling, owner, remote, state: "local", reason: "remote create failed" };
    }
  }

  writeTemplates(layout);
  const pushed = await initialCommit(layout);
  const state: MetaRepoState = pushed ? "synced" : "local";
  const marker: Marker = { name: sibling, owner, remote, state, at: Date.now() };
  writeMarker(layout, marker);
  return {
    ...metaRepoInfo(layout),
    name: sibling,
    owner,
    remote,
    state,
    ...(pushed ? {} : { reason: "initial push failed; local only" }),
  };
}

/**
 * Stage only the named paths (repo-relative to .machine_code/), commit,
 * pull --rebase, and push. Returns false on any failure; never sweeps
 * unrelated dirty files into the commit. Caller supplies the paths so a
 * human's uncommitted config edits stay theirs.
 */
export async function surgicalCommit(
  layout: Layout,
  paths: string[],
  message: string,
): Promise<boolean> {
  if (!existsSync(join(layout.repoDir, ".git"))) return false;
  if (paths.length === 0) return false;
  try {
    const add = await git(layout.repoDir, ["add", "--", ...paths]);
    if (add.code !== 0) return false;
    const staged = await git(layout.repoDir, ["diff", "--cached", "--quiet"]);
    if (staged.code === 0) return true; // nothing staged: already committed

    // Pull before committing so a local commit rides on top of the remote.
    await git(layout.repoDir, ["pull", "--rebase", "origin", "main"]);
    const commit = await git(layout.repoDir, ["commit", "-m", message]);
    if (commit.code !== 0) return false;
    const push = await git(layout.repoDir, ["push", "origin", "HEAD:main"]);
    return push.code === 0;
  } catch {
    return false;
  }
}

/** First commit of a freshly initialized nested repo. */
async function initialCommit(layout: Layout): Promise<boolean> {
  const candidates = [".gitignore", "gates.toml", "mounts.toml", "allowed_scripts.toml", "RULES.md"];
  const paths = candidates.filter((name) => existsSync(join(layout.repoDir, name)));
  return surgicalCommit(layout, paths, "initialize nested machine_code repo");
}

/** Serializes scheduled commits: two issue writes in the same tick must not
 * race on the index. */
let commitQueue: Promise<void> = Promise.resolve();

/**
 * Fire-and-forget commit of named nested-repo paths (issue and config
 * changes). Serialized, best-effort, and never throws: a failed push leaves a
 * local commit, and the next change rides along with it. Callers stay
 * synchronous — a TUI keystroke must not wait on the network.
 */
export function scheduleCommit(repoRoot: string, paths: string[], message: string): void {
  if (paths.length === 0) return;
  const dir = join(repoRoot, ".machine_code");
  if (!existsSync(join(dir, ".git"))) return;
  commitQueue = commitQueue
    .then(async () => {
      const layout = { repoDir: dir } as Layout;
      await surgicalCommit(layout, paths, message);
    })
    .catch(() => undefined);
}

/** Event-driven pull of the nested repo (startup, sync, before a push). */
export async function metaRepoPull(layout: Layout): Promise<boolean> {
  if (!existsSync(join(layout.repoDir, ".git"))) return false;
  const result = await git(layout.repoDir, ["pull", "--rebase", "origin", "main"]);
  return result.code === 0;
}

/** Compact status token for footers/doctor: CFG✓ / CFG! / CFG—. */
export function metaRepoToken(state: MetaRepoState): string {
  return state === "synced" ? "CFG✓" : state === "local" ? "CFG!" : "CFG—";
}

/** Re-exported for tests that need the derived name without a Layout. */
export function siblingRepoName(name: string): string {
  return `${name}_machine_code`;
}
