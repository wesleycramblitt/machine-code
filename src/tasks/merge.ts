/**
 * machine_code — final branch merge.
 *
 * The feature branch is synced with the base branch *before* the build gate
 * (see `tasks/sync.ts` and the runner-owned `vcs:sync` gate) and merged into
 * the base branch only after every gate passes. Conflicts surface in the
 * worktree, where the same run can resolve them, instead of on main at the end.
 */
import { runProc } from "../proc.js";
import { runMainBuild } from "../commands/build.js";
import { commitWorktree, defaultBaseBranch, withMergeLock } from "../worktree.js";
import {
  abortMerge,
  conflictedFiles,
  firstLine,
  git,
  ok,
  refExists,
  syncWorktreeWithMain,
  type GitResult,
} from "./sync.js";

export { abortMergeIfInProgress } from "./sync.js";

/** Commits dirty work, or accepts an existing commit on the branch.
 *
 * `baseBranch` must be the run's base branch when `path` is a run worktree:
 * `defaultBaseBranch` cannot infer it there (the current branch is the
 * feature branch), and comparing the branch against itself reports a clean
 * run as "no committable change". */
export async function ensureCommitted(
  path: string,
  baseRef: string | undefined,
  message: string,
  baseBranch?: string,
): Promise<string | null> {
  const committed = await commitWorktree({ path, message });
  if (committed.sha) return committed.sha;
  // Compare against the *current* base branch, not the run's start ref:
  // the sync gate fast-forwards main into the branch, and those commits are
  // not the agent's work. `origin/main..HEAD` is empty for a no-op run.
  // `--no-merges` excludes the sync merge itself, which would otherwise
  // count a no-op run as having work.
  const branch = baseBranch?.trim() || (await defaultBaseBranch(path));
  let base = `origin/${branch}`;
  if (!(await refExists(path, base))) base = branch;
  if (!(await refExists(path, base))) base = baseRef ?? branch;
  // Compare the branch's content against the base, not its commit count: a
  // branch can carry its work inside merge commits (which `rev-list
  // --no-merges` excludes), and a commit that reverts itself has nothing to
  // merge. `base...HEAD` diffs from the merge base, so commits the base
  // already contains never count as work. Exit 0 = identical, 1 = changes.
  const diff = await runProc("git", ["diff", "--quiet", `${base}...HEAD`], {
    cwd: path,
    timeoutMs: 30_000,
  });
  if (diff.outcome !== "exit" || diff.code !== 1) return null;
  const head = await runProc("git", ["rev-parse", "HEAD"], { cwd: path, timeoutMs: 30_000 });
  return head.stdout.trim() || null;
}

export interface MergeReporter {
  /** Record a phase so the run timeline explains the post-finish wait. */
  event(type: string, data?: Record<string, unknown>): void;
  /** Supervise the main rebuild so it appears in the run's process list. */
  processes?: import("../processes/supervisor.js").ProcessSupervisor;
}

/**
 * Merge a feature branch into the base branch and push. The branch is synced
 * with upstream first (normally a no-op because the sync gate already did it),
 * then merged, rebuilt, and pushed under a per-repo merge lock so parallel
 * runs finish one after another instead of racing each other's push.
 */
export async function mergeBranchIntoMain(
  topRoot: string,
  worktreeRoot: string,
  branch: string,
  reporter?: MergeReporter,
): Promise<{ ok: boolean; detail?: string; mergeCommit?: string }> {
  const startedAt = Date.now();
  reporter?.event("merge_started", { branch });
  return withMergeLock(topRoot, async () => {
    reporter?.event("merge_locked", { branch, waitMs: Date.now() - startedAt });
    const baseBranch = await defaultBaseBranch(topRoot);
    let failure: string | undefined;
    /** One git call, reported so the timeline shows each merge phase. */
    const runGit = async (cwd: string, args: string[], what: string, timeoutMs = 30_000): Promise<GitResult> => {
      const at = Date.now();
      const result = await git(cwd, args, timeoutMs);
      reporter?.event("merge_step", { what, ok: ok(result), durationMs: Date.now() - at });
      return result;
    };
    const step = async (args: string[], cwd: string, what: string, timeoutMs = 30_000): Promise<boolean> => {
      const result = await runGit(cwd, args, what, timeoutMs);
      if (ok(result)) return true;
      // Git reports merge conflicts on stdout ("CONFLICT ..."), not stderr,
      // so a stderr-only message renders as an opaque "exit 1".
      const lines = [...result.stdout.split("\n"), ...result.stderr.split("\n")].map((line) => line.trim()).filter(Boolean);
      const conflicts = lines.filter((line) => /conflict/i.test(line)).slice(0, 5);
      const first = conflicts.length > 0 ? conflicts.join("; ") : firstLine(result.stderr);
      const desc = `${what} failed (${result.outcome}${result.code === null ? "" : ` exit ${result.code}`})${first ? `: ${first}` : ""}`;
      process.stderr.write(`merge ${branch}: ${desc}\n`);
      if (!failure) failure = desc;
      return false;
    };
    const fail = (detail?: string): { ok: boolean; detail?: string } => {
      const resolved = detail ?? failure;
      reporter?.event("merge_failed", {
        branch,
        ...(resolved ? { detail: resolved } : {}),
        durationMs: Date.now() - startedAt,
      });
      return { ok: false, detail: resolved };
    };
    // A push that never got an exit (timeout/spawn-error) may or may not have
    // landed; retrying is safe (merge + push are idempotent here).
    const pushRetryable = (out: GitResult): boolean =>
      out.outcome !== "exit" ||
      /non-fast-forward|fetch first|stale info|rejected/i.test(`${out.stdout}\n${out.stderr}`);
    try {
      // Retry loop for push races: another merger may land between our merge
      // and our push. Content conflicts fail immediately (retrying cannot
      // help); only a rejected push loops back to fetch and merge again.
      for (let attempt = 1; ; attempt += 1) {
        await step(["fetch", "origin"], topRoot, "fetch", 60_000);
        const syncStartedAt = Date.now();
        const sync = await syncWorktreeWithMain(worktreeRoot, { fetch: false, abortOnConflict: true });
        reporter?.event("merge_step", { what: "sync worktree", ok: sync.ok, durationMs: Date.now() - syncStartedAt });
        if (!sync.ok) {
          return fail(
            `sync conflicts in: ${sync.conflicts.length > 0 ? sync.conflicts.join(", ") : sync.detail} — ` +
              `re-run the issue so the agent can resolve them; the branch keeps all committed work`,
          );
        }
        if (!(await step(["merge", branch, "--no-ff", "-m", `merge ${branch}`], topRoot, "merge", 120_000))) {
          const files = await conflictedFiles(topRoot);
          if (files.length > 0) failure = `conflicts in: ${files.join(", ")}`;
          await abortMerge(topRoot);
          return fail();
        }
        // A source merge is not a working binary for a compiled project.
        const buildStartedAt = Date.now();
        reporter?.event("main_build_started", { branch });
        const build = await runMainBuild(topRoot, reporter?.processes);
        reporter?.event("main_build_finished", {
          branch,
          ok: build.ok,
          skipped: build.skipped === true,
          durationMs: Date.now() - buildStartedAt,
        });
        if (!build.ok) {
          process.stderr.write(`main build failed after merge: ${build.text}\n`);
          // The merge is local-only (nothing pushed yet): roll main back so
          // the next sync/merge starts clean instead of seeing a poisoned tip.
          await runGit(topRoot, ["reset", "--hard", "ORIG_HEAD"], "rollback", 30_000);
          return fail(`main build failed after merge: ${build.text}`);
        }
        const push = await runGit(topRoot, ["push", "origin", baseBranch], "push main", 60_000);
        if (ok(push)) break;
        const pushErr = `${firstLine(push.stderr)} (${push.outcome}${push.code === null ? "" : ` exit ${push.code}`})`;
        if (attempt >= 3 || !pushRetryable(push)) return fail(`push failed: ${pushErr}`);
        process.stderr.write(`merge ${branch}: push lost a race with another merger, retrying (${attempt}/3)\n`);
      }
      // Local main is the merge commit and the push just landed it, but
      // verify origin agrees: a concurrent push landing between our push
      // and this check means we are behind again. Loud, never fatal here —
      // the next run's pre-run sync fast-forwards.
      await runGit(topRoot, ["fetch", "origin"], "verify fetch", 60_000);
      const headCheck = await runGit(topRoot, ["rev-parse", "HEAD"], "verify head", 15_000);
      const originCheck = await runGit(topRoot, ["rev-parse", "--verify", `origin/${baseBranch}`], "verify origin", 15_000);
      if (
        ok(headCheck) && ok(originCheck) &&
        headCheck.stdout.trim() !== originCheck.stdout.trim()
      ) {
        process.stderr.write(
          `merge ${branch}: pushed ${headCheck.stdout.trim().slice(0, 12)} but origin/${baseBranch} is ${originCheck.stdout.trim().slice(0, 12)} (another merger landed after); next run syncs\n`,
        );
      }
      // Delete the remote branch (may fail if it was never pushed — fine).
      await runGit(topRoot, ["push", "origin", "--delete", branch], "delete remote branch", 15_000);
      // The worktree checks the branch out, so remove it before deleting.
      if (!(await step(["worktree", "remove", worktreeRoot], topRoot, "worktree remove"))) return fail();
      if (!(await step(["branch", "-D", branch], topRoot, "branch -D"))) return fail();
      const head = await runGit(topRoot, ["rev-parse", "HEAD"], "read merge commit", 15_000);
      const mergeCommit = ok(head) ? head.stdout.trim() || undefined : undefined;
      reporter?.event("merge_completed", { branch, mergeCommit, durationMs: Date.now() - startedAt });
      return { ok: true, mergeCommit };
    } catch (error) {
      const detail = `merge ${branch} failed: ${(error as Error).message}`;
      process.stderr.write(`${detail}\n`);
      return fail(detail);
    }
  }, () => reporter?.event("merge_lock_wait", { branch }));
}
