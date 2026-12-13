/**
 * machine_code — worktree isolation: one worktree per run, one branch per feature.
 *
 * Branches belong to features (`mc/feature/<n>-<slug>`); worktrees belong
 * to runs (`.machine_code/local/worktrees/<run-id>`). A mutating run never
 * touches the main tree: tools, commands, gates, and LSP all run with
 * `toolRoot` = the run's worktree, while run state, spend, instances, and
 * context sources stay rooted at `repoRoot`.
 *
 * Branch slugs come from the feature title (`mc/feature/12-login-form`);
 * a bare `mc/feature/<n>` (no slug) is accepted as the same branch. When the
 * title changes, the existing branch is reused — never renamed — so rename
 * lookups always check git for `mc/feature/<n>*` before creating.
 *
 * All git calls are argument vectors through runProc — no shell, no network,
 * no provider secrets.
 */
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { AsyncLocalStorage } from "node:async_hooks";
import { runProc } from "./proc.js";
import type { ProcessSupervisor } from "./processes/supervisor.js";
import type { Layout } from "./paths.js";
import { layout } from "./paths.js";
import { loadMachineConfig } from "./config.js";
import { writeJsonAtomic, isActiveStatus, type RunSummary } from "./state/run-schema.js";
import { listRuns } from "./state/runs.js";

export class WorktreeError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

const GIT_ENV = { GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0" };

interface GitResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

const worktreeSupervisor = new AsyncLocalStorage<ProcessSupervisor>();

async function git(cwd: string, args: string[], timeoutMs = 30_000): Promise<GitResult> {
  const supervisor = worktreeSupervisor.getStore();
  if (supervisor) {
    const run = await supervisor.run("git", args, {
      cwd,
      timeoutMs,
      env: GIT_ENV,
      origin: "tool",
      name: "worktree:git",
    });
    return run.result;
  }
  return runProc("git", args, { cwd, timeoutMs, env: GIT_ENV });
}

async function gitOrThrow(cwd: string, args: string[], what: string): Promise<string> {
  const result = await git(cwd, args);
  if (result.code !== 0) {
    throw new WorktreeError("git_error", `${what} failed: ${result.stderr.trim() || `exit ${result.code}`}`);
  }
  return result.stdout;
}

/* ------------------------------------------------------------- inspection */

interface WorktreeEntry {
  path: string;
  branch?: string;
  detached: boolean;
}

async function worktreeList(repoRoot: string): Promise<WorktreeEntry[]> {
  const out = await gitOrThrow(repoRoot, ["worktree", "list", "--porcelain"], "worktree list");
  const entries: WorktreeEntry[] = [];
  let current: WorktreeEntry | null = null;
  for (const rawLine of out.split("\n")) {
    const line = rawLine.trim();
    if (line === "") {
      if (current) entries.push(current);
      current = null;
      continue;
    }
    if (line.startsWith("worktree ")) {
      current = { path: line.slice("worktree ".length).trim(), detached: false };
    } else if (current) {
      if (line.startsWith("branch ")) {
        const ref = line.slice("branch ".length).trim();
        current.branch = ref.replace(/^refs\/heads\//, "");
      } else if (line === "detached") {
        current.detached = true;
      }
    }
  }
  if (current) entries.push(current);
  return entries;
}

/** The main worktree root, even when called from inside a linked worktree. */
export async function mainWorktreeRoot(repoRoot: string): Promise<string> {
  const entries = await worktreeList(repoRoot);
  const first = entries[0];
  if (!first) {
    // Bare fallback: rev-parse still answers for the main tree.
    return (await gitOrThrow(repoRoot, ["rev-parse", "--show-toplevel"], "rev-parse")).trim();
  }
  return first.path;
}

/**
 * Runner-owned paths that never block a worktree: the knowledge tree written
 * by tools, plus the gitignored runtime state directory (which now also
 * holds issues). Git reports an untracked `.machine_code/` as the bare
 * directory, which is also allowed — tracked files under it (e.g. a modified
 * policy.toml) still appear by their own path and block.
 */
export function allowedDirtyPath(path: string): boolean {
  if (path === ".machine_code" || path === ".machine_code/") return true;
  if (path === ".machine_code/issues" || path.startsWith(".machine_code/issues/")) return true;
  if (path === "knowledge" || path.startsWith("knowledge/")) return true;
  return path.startsWith(".machine_code/local/");
}

export async function dirtyPaths(root: string): Promise<string[]> {
  const out = await gitOrThrow(root, ["status", "--porcelain"], "status");
  const paths: string[] = [];
  for (const line of out.split("\n")) {
    if (line.trim() === "") continue;
    // porcelain v1: XY <path> (rename entries are "XY orig -> new")
    const body = line.slice(3);
    const arrow = body.indexOf(" -> ");
    paths.push(arrow >= 0 ? body.slice(arrow + 4) : body);
  }
  return paths;
}

/** Reject uncommitted non-runner-owned changes; artifacts are allowed. */
export async function ensureCleanMainTree(mainRoot: string): Promise<void> {
  const dirty = (await dirtyPaths(mainRoot)).filter((p) => !allowedDirtyPath(p));
  if (dirty.length > 0) {
    throw new WorktreeError(
      "worktree_requires_clean_tree",
      `uncommitted changes must be committed or stashed first: ${dirty.slice(0, 5).join(", ")}` +
        ` (or pass --base <ref> to base on another commit)`,
    );
  }
}

export async function branchExists(mainRoot: string, branch: string): Promise<boolean> {
  const result = await git(mainRoot, ["rev-parse", "--verify", `refs/heads/${branch}`]);
  return result.code === 0;
}

/** Commit state of `branch` relative to `baseBranch`: whether the branch
 * exists and how many commits it carries that the base does not have.
 * "missing" and "unchanged" branches have nothing to approve; "merged"
 * branches are already in the base and only need the issue status move. */
export type BranchState =
  | { code: "missing" }
  | { code: "unchanged" }
  | { code: "merged"; ahead: number }
  | { code: "ahead"; ahead: number };

/** Compare a branch to its base with two cheap git queries. */
export async function branchState(mainRoot: string, branch: string, baseBranch: string): Promise<BranchState> {
  if (!(await branchExists(mainRoot, branch))) return { code: "missing" };
  const count = await git(mainRoot, ["rev-list", "--count", `${baseBranch}..${branch}`]);
  const ahead = count.code === 0 ? Number.parseInt(count.stdout.trim(), 10) || 0 : 0;
  if (ahead === 0) return { code: "unchanged" };
  const merged = (await git(mainRoot, ["merge-base", "--is-ancestor", branch, baseBranch])).code === 0;
  return merged ? { code: "merged", ahead } : { code: "ahead", ahead };
}

/** Resolve the default base branch: configured, origin HEAD, main, master, current. */
export async function defaultBaseBranch(mainRoot: string): Promise<string> {
  try {
    const configured = loadMachineConfig(layout(mainRoot)).git?.baseBranch?.trim();
    if (configured && (await branchExists(mainRoot, configured))) return configured;
  } catch {
    // Unreadable machine config — fall through to git detection.
  }
  const remote = await git(mainRoot, ["symbolic-ref", "refs/remotes/origin/HEAD"]);
  if (remote.code === 0) {
    const ref = remote.stdout.trim();
    if (ref.startsWith("refs/remotes/origin/")) return ref.slice("refs/remotes/origin/".length);
  }
  for (const candidate of ["main", "master"]) {
    if (await branchExists(mainRoot, candidate)) return candidate;
  }
  const current = await git(mainRoot, ["rev-parse", "--abbrev-ref", "HEAD"]);
  return current.stdout.trim() || "main";
}

/** Validate a base reference and return its commit sha. */
export async function resolveBaseRef(mainRoot: string, ref: string): Promise<string> {
  const result = await git(mainRoot, ["rev-parse", "--verify", `${ref}^{commit}`]);
  if (result.code !== 0) {
    throw new WorktreeError("base_not_found", `base ref not found: ${ref}`);
  }
  return result.stdout.trim();
}

/** Path of the worktree holding `branch` checked out, if any.
 * Stale registrations (directory deleted, e.g. by pruning orphaned run dirs)
 * are pruned and ignored: returning a phantom path sends the run's tools at
 * a nonexistent cwd, where map/glob report zero files and git history
 * misreads look like an empty checkout. */
export async function branchCheckedOutAt(mainRoot: string, branch: string): Promise<string | null> {
  const findLive = (entries: WorktreeEntry[]): string | null => {
    for (const entry of entries) {
      if (entry.branch === branch) return entry.path;
    }
    return null;
  };
  const found = findLive(await worktreeList(mainRoot));
  if (found === null || existsSync(found)) return found;
  await git(mainRoot, ["worktree", "prune"]);
  const pruned = findLive(await worktreeList(mainRoot));
  if (pruned === null || existsSync(pruned)) return pruned;
  return null;
}

/**
 * A fork may reuse the parent's worktree when the parent is not actively
 * running. One branch cannot be checked out twice, and the parent's uncommitted
 * work is exactly what a fork usually wants to continue.
 */
export function reusableWorktree(
  parent: Pick<RunSummary, "worktree" | "branch" | "status" | "agent"> | undefined,
  branch: string | undefined,
  agent?: string,
): string | undefined {
  if (!parent || typeof parent.worktree !== "string" || !branch || parent.branch !== branch) return undefined;
  // Roles must not inherit each other's checkouts: an architect run reading an
  // engineer's unmerged WIP as ground truth scopes issues against phantom
  // code (and vice versa). Same agent reuses; anyone else gets a fresh tree.
  if (agent !== undefined && parent.agent !== agent) return undefined;
  if (parent.status === "created" || parent.status === "running" || parent.status === "awaiting_input") {
    return undefined;
  }
  return existsSync(parent.worktree) ? parent.worktree : undefined;
}

/** Find the nearest run that already owns a reusable worktree for `branch`. */
export function reusableWorktreeOwner(
  runs: readonly RunSummary[],
  branch: string | undefined,
  agent?: string,
): { run: RunSummary; path: string } | undefined {
  if (!branch) return undefined;
  for (const run of runs) {
    const path = reusableWorktree(run, branch, agent);
    if (path) return { run, path };
  }
  return undefined;
}

/**
 * Bring a reused worktree up to the current base branch. A run that failed
 * before committing otherwise hands the next attempt a checkout many commits
 * behind main — including files main has since deleted. Uncommitted work is
 * committed first so it survives the merge; if the merge conflicts, it is
 * aborted and the branch is left exactly as it was.
 */
export type RefreshResult = "current" | "updated" | "conflict" | "skipped";

async function ensureNodeModules(path: string): Promise<void> {
  try {
    const main = await mainWorktreeRoot(path);
    const src = join(main, "node_modules");
    const dst = join(path, "node_modules");
    if (existsSync(src) && !existsSync(dst)) symlinkSync(src, dst, "dir");
  } catch {
    // Dependency sharing is a convenience; the run still has its source.
  }
}

/**
 * Copy the main checkout's `.env` into the worktree when one exists there.
 * `.env` is machine-local and gitignored, so a fresh worktree never has
 * one — but repo scripts and Makefile targets that source `$ROOT/.env`
 * (sync targets, voice generation, …) fail or resolve wrong paths without
 * it. A copy, not a symlink: the run's `.env` is its own snapshot, and an
 * agent edit inside the worktree must never rewrite the main checkout's.
 * A tracked `.env` already checked out in the worktree wins untouched.
 */
async function ensureEnvFile(path: string): Promise<void> {
  try {
    const main = await mainWorktreeRoot(path);
    if (main === path) return;
    const src = join(main, ".env");
    const dst = join(path, ".env");
    if (existsSync(src) && !existsSync(dst)) copyFileSync(src, dst);
  } catch {
    // Env sharing is a convenience; the run still has its source tree.
  }
}

export async function refreshReusedWorktree(path: string, baseBranch = "main"): Promise<RefreshResult> {
  await ensureNodeModules(path);
  await ensureEnvFile(path);
  try {
    // Pull the remote copy of this feature branch first: another machine
    // (or an interrupted run) may have pushed commits local doesn't have.
    const head = await runProc("git", ["rev-parse", "--abbrev-ref", "HEAD"], { cwd: path, timeoutMs: 20_000 });
    const branch = head.stdout.trim();
    if (!branch || branch === "HEAD") return "skipped";
    await runProc("git", ["fetch", "origin", branch], { cwd: path, timeoutMs: 60_000 });
    const remote = await runProc("git", ["rev-parse", "--verify", `origin/${branch}`], { cwd: path, timeoutMs: 20_000 });
    if (remote.code === 0) {
      const behindRemote = await runProc("git", ["rev-list", "--count", `HEAD..origin/${branch}`], {
        cwd: path,
        timeoutMs: 20_000,
      });
      if (behindRemote.code !== 0) return "skipped";
      if (Number(behindRemote.stdout.trim()) > 0) {
        const ff = await runProc("git", ["merge", "--ff-only", `origin/${branch}`], { cwd: path, timeoutMs: 60_000 });
        // Non-fast-forward (both sides moved) is left for the sync gate,
        // which resolves it in-run with agent help.
        if (ff.code !== 0) return "conflict";
      }
    }
    // Merge the freshest base: prefer the just-fetched remote ref, fall back
    // to the local branch when offline.
    await runProc("git", ["fetch", "origin", baseBranch], { cwd: path, timeoutMs: 60_000 });
    const originBase = await runProc("git", ["rev-parse", "--verify", `origin/${baseBranch}`], { cwd: path, timeoutMs: 20_000 });
    const baseRef = originBase.code === 0 ? `origin/${baseBranch}` : baseBranch;
    const base = await runProc("git", ["rev-parse", "--verify", baseRef], { cwd: path, timeoutMs: 20_000 });
    if (base.code !== 0) return "skipped";
    const behind = await runProc("git", ["rev-list", "--count", `HEAD..${baseRef}`], { cwd: path, timeoutMs: 20_000 });
    if (behind.code !== 0) return "skipped";
    if (Number(behind.stdout.trim()) === 0) return "current";
    const status = await runProc("git", ["status", "--porcelain"], { cwd: path, timeoutMs: 20_000 });
    if (status.code !== 0) return "skipped";
    if (status.stdout.trim() !== "") {
      const add = await runProc("git", ["add", "-A"], { cwd: path, timeoutMs: 30_000 });
      if (add.code !== 0) return "skipped";
      const commit = await runProc(
        "git",
        ["commit", "-m", "wip: preserve work from the previous run"],
        { cwd: path, timeoutMs: 60_000 },
      );
      if (commit.code !== 0) return "skipped";
    }
    const merge = await runProc("git", ["merge", baseRef, "--no-edit"], { cwd: path, timeoutMs: 120_000 });
    if (merge.code !== 0) {
      await runProc("git", ["merge", "--abort"], { cwd: path, timeoutMs: 30_000 });
      return "conflict";
    }
    return "updated";
  } catch {
    return "skipped";
  }
}

/* ------------------------------------------------------------- creation */

export type WorktreeKind = "run" | "issue";

export interface WorktreeRequest {
  layout: Layout;
  runId: string;
  kind: WorktreeKind;
  /** Issue slug for `kind === "issue"`; branch is `mc/<slug>`. */
  slug?: string;
  /** Explicit feature branch override (the issue's durable branch name). */
  branch?: string;
  /** Explicit base branch/ref override. */
  base?: string;
  /** Optional run supervisor for worktree git processes. */
  processes?: ProcessSupervisor;
}

export interface WorktreeSpec {
  path: string;
  branch: string;
  baseRef: string;
  baseBranch: string;
  linkedDirs: string[];
  skippedLinks: string[];
  createdBranches: string[];
  materialized: string[];
}

function branchFor(kind: WorktreeKind, runId: string, slug?: string): string {
  if (slug) return `mc/${slug}`;
  return `mc/run/${runId}`;
}

/** Shared dependency trees needed to build/test the worktree. */
async function dependencyLinks(layout: Layout): Promise<string[]> {
  return existsSync(join(layout.repoRoot, "node_modules")) ? ["node_modules"] : [];
}

function validateLink(link: string): void {
  if (link.length === 0) throw new WorktreeError("invalid_worktree_link", "empty worktree link");
  if (link.startsWith("/")) throw new WorktreeError("invalid_worktree_link", `absolute link path: ${link}`);
  const parts = link.split("/");
  if (parts.includes("..")) throw new WorktreeError("invalid_worktree_link", `link escapes the repo: ${link}`);
}

async function linkDependencies(
  mainRoot: string,
  worktreePath: string,
  links: string[],
): Promise<{ linked: string[]; skipped: string[] }> {
  const linked: string[] = [];
  const skipped: string[] = [];
  for (const link of links) {
    try {
      validateLink(link);
    } catch (error) {
      skipped.push(`${link} (invalid)`);
      continue;
    }
    const src = join(mainRoot, link);
    const dst = join(worktreePath, link);
    let srcIsDir = false;
    try {
      srcIsDir = statSync(src).isDirectory();
    } catch {
      srcIsDir = false;
    }
    if (!srcIsDir) {
      skipped.push(link);
      continue;
    }
    if (existsSync(dst)) {
      skipped.push(`${link} (already present)`);
      continue;
    }
    mkdirSync(dirname(dst), { recursive: true });
    symlinkSync(src, dst, "dir");
    linked.push(link);
  }
  return { linked, skipped };
}

/**
 * Create (or reuse) the run's worktree and its branches.
 * Throws WorktreeError with a stable code on any precondition failure;
 * the caller records events and updates run.json.
 */
export async function createWorktree(req: WorktreeRequest): Promise<WorktreeSpec> {
  return req.processes
    ? worktreeSupervisor.run(req.processes, () => createWorktreeBody(req))
    : createWorktreeBody(req);
}

async function createWorktreeBody(req: WorktreeRequest): Promise<WorktreeSpec> {
  const layout = req.layout;
  const mainRoot = await mainWorktreeRoot(layout.repoRoot);
  const path = join(layout.localDir, "worktrees", req.runId);
  const branch = req.branch?.trim() || branchFor(req.kind, req.runId, req.slug);
  const createdBranches: string[] = [];

  // Clean preflight always applies to the MAIN worktree.
  await ensureCleanMainTree(mainRoot);

  // Base resolution: explicit --base wins; otherwise the default base branch.
  let configuredBase: string | undefined;
  try {
    configuredBase = loadMachineConfig(layout).git?.baseBranch;
  } catch {
    configuredBase = undefined;
  }
  const defaultBase = configuredBase ?? (await defaultBaseBranch(mainRoot));
  const baseBranch = req.base ?? defaultBase;

  const baseRef = await resolveBaseRef(mainRoot, baseBranch);

  // One checkout per branch: git forbids two worktrees on one branch anyway.
  const checkedOut = await branchCheckedOutAt(mainRoot, branch);
  if (checkedOut) {
    throw new WorktreeError(
      "branch_checked_out",
      `branch ${branch} is already checked out at ${checkedOut}; ` +
        "fork the run that owns it or remove that worktree before creating another",
    );
  }

  // Stale leftovers (dir without worktree registration) are removed.
  if (existsSync(path)) {
    const registered = (await worktreeList(mainRoot)).some((e) => e.path === path);
    if (registered) {
      throw new WorktreeError("worktree_exists", `worktree already registered at ${path}`);
    }
    rmSync(path, { recursive: true, force: true });
  }

  if (await branchExists(mainRoot, branch)) {
    // Local branch exists: fast-forward it from the remote copy first so a
    // new run never starts behind pushed work from another machine.
    await git(mainRoot, ["fetch", "origin", `${branch}:${branch}`]).catch(() => undefined);
    // Reuse the branch across runs (fresh worktree, same branch).
    await gitOrThrow(mainRoot, ["worktree", "add", path, branch], `worktree add ${branch}`);
  } else if (
    (await git(mainRoot, ["fetch", "origin", `${branch}:${branch}`])).code === 0 &&
    (await branchExists(mainRoot, branch))
  ) {
    // Worktree pruned but branch survives on the remote: resume from it.
    await gitOrThrow(mainRoot, ["worktree", "add", path, branch], `worktree add ${branch}`);
  } else {
    // Two creators can race past the branchExists check together; if the
    // branch appeared in between, plain-add instead of failing outright.
    try {
      await gitOrThrow(mainRoot, ["worktree", "add", "-b", branch, path, baseRef], `worktree add ${branch}`);
      createdBranches.push(branch);
    } catch (error) {
      if (error instanceof WorktreeError && /already exists/i.test(error.message) && (await branchExists(mainRoot, branch))) {
        await gitOrThrow(mainRoot, ["worktree", "add", path, branch], `worktree add ${branch}`);
      } else {
        throw error;
      }
    }
  }

  const { linked, skipped } = await linkDependencies(mainRoot, path, await dependencyLinks(layout));
  await ensureEnvFile(path);

  const materialized: string[] = [];

  return {
    path,
    branch,
    baseRef,
    baseBranch,
    linkedDirs: linked,
    skippedLinks: skipped,
    createdBranches,
    materialized,
  };
}

/* ------------------------------------------------------------- removal */

export interface RemoveOptions {
  layout: Layout;
  runId: string;
  deleteBranch?: boolean;
  force?: boolean;
  /** Optional run supervisor for worktree git processes. */
  processes?: ProcessSupervisor;
}

function runUsesWorktree(run: RunSummary, path: string, ownerRunId: string | undefined): boolean {
  return run.worktree === path || (ownerRunId !== undefined && run.worktreeOwnerRunId === ownerRunId);
}

/** Remove a run's worktree; refuses while any active run owns or shares it. */
export async function removeWorktree(opts: RemoveOptions): Promise<void> {
  return opts.processes
    ? worktreeSupervisor.run(opts.processes, () => removeWorktreeBody(opts))
    : removeWorktreeBody(opts);
}

async function removeWorktreeBody(opts: RemoveOptions): Promise<void> {
  const layout = opts.layout;
  const path = join(layout.localDir, "worktrees", opts.runId);
  const runs = listRuns(layout);
  const blocking = runs.filter(
    (r) => isActiveStatus(r.status) && (r.worktree === path || r.worktreeOwnerRunId === opts.runId),
  );
  if (blocking.length > 0) {
    throw new WorktreeError(
      "worktree_active",
      `worktree for run ${opts.runId} is still in use by active run(s): ${blocking.map((r) => r.id).join(", ")}`,
    );
  }
  const owner = runs.find((r) => r.worktree === path);
  const branch = owner?.branch;
  const mainRoot = await mainWorktreeRoot(layout.repoRoot);
  if (existsSync(path)) {
    const args = ["worktree", "remove", ...(opts.force ? ["--force"] : []), path];
    const result = await git(mainRoot, args);
    if (result.code !== 0) {
      throw new WorktreeError(
        "worktree_remove_failed",
        `git worktree remove failed: ${result.stderr.trim()} (retry with --force to discard uncommitted changes)`,
      );
    }
  }
  await git(mainRoot, ["worktree", "prune"]);
  if (opts.deleteBranch && branch && branch.startsWith("mc/")) {
    await git(mainRoot, ["branch", "-D", branch]);
  }
}

/* ------------------------------------------------------------- commits */

/** Stage everything in the worktree and commit; null when there is nothing to commit. */
export async function commitWorktree(input: {
  path: string;
  message: string;
  processes?: ProcessSupervisor;
}): Promise<{ sha: string | null }> {
  return input.processes
    ? worktreeSupervisor.run(input.processes, () => commitWorktreeBody(input))
    : commitWorktreeBody(input);
}

async function commitWorktreeBody(input: { path: string; message: string }): Promise<{ sha: string | null }> {
  await gitOrThrow(input.path, ["add", "-A"], "git add");
  const status = await git(input.path, ["status", "--porcelain"]);
  if (status.stdout.trim() === "") return { sha: null };
  let commit = await git(input.path, ["commit", "-m", input.message]);
  if (commit.code !== 0) {
    // No configured identity: fall back to a runner identity.
    commit = await git(input.path, [
      "-c",
      "user.name=machine_code",
      "-c",
      "user.email=machine_code@localhost",
      "commit",
      "-m",
      input.message,
    ]);
    if (commit.code !== 0) {
      throw new WorktreeError("commit_failed", `git commit failed: ${commit.stderr.trim()}`);
    }
  }
  const sha = (await gitOrThrow(input.path, ["rev-parse", "HEAD"], "rev-parse")).trim();
  return { sha };
}

/* ------------------------------------------------------------- pruning */

/** Remove orphaned worktree dirs (no run dir anymore) and prune git metadata. */
export async function pruneWorktrees(
  layout: Layout,
  processes?: ProcessSupervisor,
): Promise<{ removed: number }> {
  return processes
    ? worktreeSupervisor.run(processes, () => pruneWorktreesBody(layout))
    : pruneWorktreesBody(layout);
}

async function pruneWorktreesBody(layout: Layout): Promise<{ removed: number }> {
  let mainRoot: string;
  try {
    mainRoot = await mainWorktreeRoot(layout.repoRoot);
  } catch {
    return { removed: 0 };
  }
  const live = new Set(listRuns(layout).map((r) => r.id));
  const dir = join(layout.localDir, "worktrees");
  let removed = 0;
  if (existsSync(dir)) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      if (live.has(entry.name)) continue;
      rmSync(join(dir, entry.name), { recursive: true, force: true });
      removed += 1;
    }
  }
  if (removed > 0) await git(mainRoot, ["worktree", "prune"]);
  return { removed };
}

/* ------------------------------------------------------------- resume */

/**
 * Recreate a missing worktree from its existing branch (resume path).
 * Committed work is preserved; uncommitted work is gone with the old dir.
 */
export async function recreateWorktreeFromBranch(
  layout: Layout,
  runId: string,
  branch: string,
  processes?: ProcessSupervisor,
): Promise<string> {
  return processes
    ? worktreeSupervisor.run(processes, () => recreateWorktreeFromBranchBody(layout, runId, branch))
    : recreateWorktreeFromBranchBody(layout, runId, branch);
}

async function recreateWorktreeFromBranchBody(layout: Layout, runId: string, branch: string): Promise<string> {
  const mainRoot = await mainWorktreeRoot(layout.repoRoot);
  if (!(await branchExists(mainRoot, branch))) {
    throw new WorktreeError("branch_missing", `branch ${branch} no longer exists`);
  }
  const path = join(layout.localDir, "worktrees", runId);
  if (existsSync(path)) {
    const registered = (await worktreeList(mainRoot)).some((e) => e.path === path);
    if (!registered) {
      rmSync(path, { recursive: true, force: true });
    } else {
      // A registered dir is only reusable when it actually holds `branch`;
      // anything else (a reused runId, a manual checkout) is not this run.
      const head = await git(path, ["rev-parse", "--abbrev-ref", "HEAD"]);
      const actual = head.code === 0 ? head.stdout.trim() : "";
      if (actual === branch) return path;
      throw new WorktreeError(
        "worktree_branch_mismatch",
        `worktree at ${path} holds ${actual || "(unknown)"}, not ${branch}; remove it before resuming`,
      );
    }
  }
  await gitOrThrow(mainRoot, ["worktree", "add", path, branch], `worktree add ${branch}`);
  return path;
}

/* ------------------------------------------------------------- merge lock */

/** How long to wait for another run's merge before giving up. */
const MERGE_LOCK_WAIT_MS = 3 * 60_000;

function mergeLockDir(mainRoot: string): string {
  return join(mainRoot, ".machine_code", "local", "merge.lock");
}

/**
 * Serialize merges per repo. Concurrent runs racing sync → merge → push
 * corrupt each other's push (non-fast-forward) or stack conflicts on a
 * moving main. mkdir is atomic: exactly one holder wins. A lock is only
 * ever cleared when its holder is provably gone (dead pid, or an owner
 * file so broken it could never belong to a live holder); a live holder
 * is never evicted no matter how long it runs. Waiters give up after
 * 3 minutes and fail loudly instead of merging blind.
 */
export async function withMergeLock<T>(
  mainRoot: string,
  fn: () => Promise<T>,
  onWait?: () => void,
): Promise<T> {
  const dir = mergeLockDir(mainRoot);
  mkdirSync(join(mainRoot, ".machine_code", "local"), { recursive: true });
  const ownerFile = join(dir, "owner.json");
  const me = JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() });
  const deadline = Date.now() + MERGE_LOCK_WAIT_MS;
  let announcedWait = false;
  for (;;) {
    try {
      mkdirSync(dir);
      break;
    } catch {
      // Held by another run — check whether it is still alive below.
    }
    if (!announcedWait) {
      announcedWait = true;
      try {
        onWait?.();
      } catch {
        // Observation must never break the merge.
      }
    }
    let stale = false;
    try {
      const raw = JSON.parse(readFileSync(ownerFile, "utf8")) as { pid?: unknown; startedAt?: unknown };
      const pid = typeof raw.pid === "number" ? raw.pid : NaN;
      let alive = Number.isFinite(pid);
      if (alive) {
        try {
          process.kill(pid, 0);
        } catch {
          alive = false;
        }
      }
      // A live holder is never stale, however old: evicting it would run
      // two merges at once. Only a dead holder (or garbage no live holder
      // could have written) may be cleared.
      if (!alive) stale = true;
    } catch {
      // Unreadable/truncated owner: no live holder can own this state (a
      // live holder wrote valid JSON right after mkdir). Clear it so one
      // torn write cannot stall waiters for the full 3 minutes.
      stale = true;
    }
    if (stale) {
      rmSync(dir, { recursive: true, force: true });
      continue;
    }
    if (Date.now() >= deadline) {
      throw new WorktreeError("merge_lock_busy", `another run is merging (lock ${dir}); retry once it finishes`);
    }
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  try {
    // Atomic owner write (tmp + rename): readers never see a torn file.
    const tmp = `${ownerFile}.${process.pid}.tmp`;
    writeFileSync(tmp, me, "utf8");
    renameSync(tmp, ownerFile);
    return await fn();
  } finally {
    // Release only our own lock: if our ownership somehow lapsed (stale
    // clear raced us), never delete a successor's lock.
    try {
      if (readFileSync(ownerFile, "utf8") === me) rmSync(dir, { recursive: true, force: true });
    } catch {
      // Owner already gone — nothing to release.
    }
  }
}

/**
 * Fork inheritance: apply the parent worktree's uncommitted diff (vs its base)
 * into a freshly created child worktree. Conflicts fail explicitly — never
 * guessed around.
 */
export async function inheritWorktreePatch(input: {
  parentWorktree: string;
  parentBaseRef?: string;
  childWorktree: string;
}): Promise<{ bytes: number }> {
  const diff = await git(
    input.parentWorktree,
    ["diff", input.parentBaseRef ?? "HEAD"],
    60_000,
  );
  if (diff.code !== 0) {
    throw new WorktreeError("fork_patch_failed", `parent diff failed: ${diff.stderr.trim()}`);
  }
  const patch = diff.stdout;
  if (patch.trim() === "") return { bytes: 0 };
  const tmp = join(input.childWorktree, ".machine_code", "local", `inherit-${Date.now()}.patch`);
  writeJsonAtomic(tmp, {}); // placeholder to create the dir; replaced below
  rmSync(tmp);
  const { writeFileSync } = await import("node:fs");
  writeFileSync(tmp, patch, "utf8");
  const apply = await git(input.childWorktree, ["apply", "--whitespace=nowarn", tmp]);
  rmSync(tmp, { force: true });
  if (apply.code !== 0) {
    throw new WorktreeError("fork_patch_conflict", `parent patch does not apply cleanly: ${apply.stderr.trim()}`);
  }
  return { bytes: patch.length };
}
