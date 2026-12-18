/**
 * machine_code — re-run a blocked run's gates, then commit and merge.
 *
 * A run blocks when its gates fail or the merge cannot land (conflicts).
 * Often the reason is fixed outside the run — a human resolved the conflict
 * in the worktree, or the environment changed. Re-dispatching the model for
 * that would burn a full run to re-verify work that is already written.
 *
 * This path does the runner's half only: resolve the gates from the issue,
 * run them in the run's own worktree (sync + build/test/...), then commit,
 * push, and merge exactly as a completed run would. No model call.
 */
import { existsSync } from "node:fs";
import { layout } from "../paths.js";
import { findRunAnywhere, fail, printRunOutcome, EXIT } from "./common.js";
import { RunRecorder } from "../state/runs.js";
import { reconcileRun } from "../state/runs.js";
import { appendIssueGateFailure, findIssue, gateFailureAttempts, moveIssue, updateIssueMeta } from "../plan/issues.js";
import { issueToTaskPacket, runIssuePostScripts } from "../tasks/issue.js";
import { ProcessSupervisor } from "../processes/supervisor.js";
import { gateCommandMap, gateFailureText, resolveGates, resolvePostScripts, runGates, withSyncGate } from "../verify.js";
import { ensureCommitted, mergeBranchIntoMain } from "../tasks/merge.js";
import { pushFeatureBranch } from "../tasks/sync.js";
import { recreateWorktreeFromBranch, branchExists } from "../worktree.js";
import { parseFlags } from "./common.js";

/** Statuses a re-gate may repair. Completed work has nothing to prove. */
const REGATE_STATUSES = new Set(["blocked", "failed", "interrupted"]);

export async function cmdRegates(id: string | undefined, argv: string[]): Promise<number> {
  const { flags } = parseFlags(argv);
  if (!id) fail("regates needs a run id");
  const found = findRunAnywhere(layout().home, id);
  if (!found) fail(`no such run: ${id}`);
  const summary = reconcileRun(found.run.summary);
  const l = layout(summary.repoRoot || found.layout.repoRoot);

  if (!REGATE_STATUSES.has(summary.status)) {
    process.stdout.write(`run ${id} is ${summary.status}; only a blocked, failed, or interrupted run re-gates\n`);
    return 0;
  }

  // Resolve the gates first: a run with nothing to prove is an instant pass,
  // but a run with no issue has no contract at all.
  const issue = summary.itemId ? findIssue(l, summary.itemId) : null;
  if (!issue) fail(`run ${id} has no issue attached; nothing defines what to verify`);
  // Scripts are discovered from the HEAD repo root (trust is judged against
  // the committed tree) and execute from the tree being gated. The run
  // worktree is agent-editable, so worktree scripts must never enter a
  // command map (see src/commands/scripts.ts).
  const gateCommands = gateCommandMap(l);
  const issueGates = resolveGates(issueToTaskPacket(issue), gateCommands);
  // No acceptance gate is an instant pass: the issue declares nothing to
  // prove, so re-gating just lands the work. The sync gate still runs.
  if (issueGates.length === 0) {
    process.stdout.write(`run ${id}: issue has no acceptance gates; gates pass instantly\n`);
  }
  const gates = withSyncGate(issueGates, summary.baseBranch);

  if (flags.has("dry-run")) {
    const target = summary.worktree && existsSync(summary.worktree)
      ? summary.worktree
      : summary.branch
        ? `worktree missing; would rebuild from branch ${summary.branch}`
        : "worktree missing and no branch to rebuild it from";
    const postScripts = issue ? resolvePostScripts(issueToTaskPacket(issue)) : [];
    process.stdout.write(
      `run ${id} (${summary.status}) in ${target}\n` +
        gates.map((gate) => `  ${gate.command}${gate.args && Object.keys(gate.args).length > 0 ? ` ${JSON.stringify(gate.args)}` : ""}\n`).join("") +
        (postScripts.length > 0
          ? `post-merge:\n${postScripts.map((s) => `  ${s.command}${s.args && Object.keys(s.args).length > 0 ? ` ${JSON.stringify(s.args)}` : ""}\n`).join("")}`
          : ""),
    );
    return 0;
  }

  // The worktree holds the work being verified. Recreate it from the branch
  // when it was pruned — the branch is the source of truth.
  let toolRoot = summary.worktree ?? "";
  if (!toolRoot || !existsSync(toolRoot)) {
    if (summary.branch && (await branchExists(l.repoRoot, summary.branch))) {
      toolRoot = await recreateWorktreeFromBranch(l, id, summary.branch);
      process.stderr.write(`recreated worktree from branch ${summary.branch}\n`);
    } else {
      fail(`run ${id} has no worktree and no branch to rebuild it from`);
    }
  }
  const runGateCommands = gateCommandMap(l);

  const recorder = RunRecorder.reopen(l, summary);
  recorder.setStatus("running", "regates");
  recorder.patchSummary({ pid: process.pid });
  recorder.event("regates_started", { fromStatus: summary.status, gates: gates.map((gate) => gate.command) });

  const result = await runGates(gates, {
    root: toolRoot,
    repoRoot: l.repoRoot,
    runDir: recorder.dir,
    commands: runGateCommands,
  });
  recorder.event("gates", {
    attempt: 1,
    passed: result.passed,
    results: result.results.map((r) => ({
      command: r.command,
      passed: r.passed,
      durationMs: r.durationMs,
      ...(r.warning ? { warning: r.warning } : {}),
      ...(r.passed ? {} : { failure: r.output.slice(0, 400) }),
    })),
  });

  if (!result.passed) {
    const failure = gateFailureText(result.results);
    const first = result.results.find((r) => !r.passed);
    // Record the reason, not just "gates failed": a re-gate that fails on an
    // infrastructure command is a different problem from a failing build.
    const firstLine = first?.output.trim().split("\n")[0]?.slice(0, 200) ?? "";
    const reason = first
      ? `gates failed on re-gate: ${first.command}${firstLine ? `: ${firstLine}` : ""}`
      : "gates failed on re-gate";
    if (issue && (issue.kind === "features" || issue.kind === "bugs")) {
      appendIssueGateFailure(issue.path, failure, gateFailureAttempts(issue.body) + 1);
      moveIssue(l, issue.slug, "failed-gates");
    }
    recorder.finalize("blocked", reason);
    printRunOutcome({ status: "blocked", finalText: failure }, recorder);
    return EXIT.blocked;
  }

  // Gates pass: land the work exactly as a completed run would.
  let commit: string | null = null;
  try {
    commit = await ensureCommitted(
      toolRoot,
      summary.baseRef,
      `mc(${issue?.slug ?? id}): ${issue?.prompt ?? summary.request ?? id}\n\nrun: ${id}\nregates: ${id}`,
      summary.baseBranch,
    );
  } catch (error) {
    const msg = `commit failed: ${error instanceof Error ? error.message : String(error)}`;
    recorder.finalize("blocked", msg);
    printRunOutcome({ status: "blocked", finalText: msg }, recorder);
    return EXIT.blocked;
  }
  if (commit) {
    recorder.patchSummary({ commit });
    recorder.event("commit_created", { sha: commit, branch: recorder.current.branch, issue: issue?.slug });
    if (recorder.current.branch) {
      await pushFeatureBranch(toolRoot, recorder.current.branch);
    }
  }

  const branch = recorder.current.branch;
  if (!branch) fail(`run ${id} has no branch to merge`);
  const merged = await mergeBranchIntoMain(l.repoRoot, toolRoot, branch, {
    event: (type, data) => recorder.event(type, data),
  });
  if (!merged.ok) {
    const msg = `merge failed: ${branch} into main${merged.detail ? ` (${merged.detail})` : ""}`;
    if (issue && (issue.kind === "features" || issue.kind === "bugs")) {
      appendIssueGateFailure(issue.path, msg, gateFailureAttempts(issue.body) + 1);
      moveIssue(l, issue.slug, "failed-gates");
    }
    recorder.event("regates_merge_failed", { branch, detail: merged.detail });
    recorder.finalize("blocked", msg);
    printRunOutcome({ status: "blocked", finalText: msg }, recorder);
    return EXIT.blocked;
  }

  recorder.event("branch_merged", { branch, mergeCommit: merged.mergeCommit, regates: true });
  // Post-merge scripts re-run here too: a post failure is one of the
  // reasons a run re-gates, and the merge above is already landed.
  if (issue && (issue.kind === "features" || issue.kind === "bugs")) {
    const postProcesses = new ProcessSupervisor({
      runId: recorder.id,
      runDir: recorder.dir,
      onEvent: (type, data) => recorder.event(type, data),
    });
    const post = await runIssuePostScripts(l, issue, {
      processes: postProcesses,
      onEvent: (type, data) => recorder.event(type, data),
    });
    if (post.ran) {
      recorder.event("post_scripts", {
        passed: post.passed,
        regates: true,
        results: post.results.map((r) => ({ command: r.command, passed: r.passed, durationMs: r.durationMs })),
      });
    }
    if (!post.passed) {
      const msg = `post-merge script failed:\n${gateFailureText(post.results)}`;
      appendIssueGateFailure(issue.path, msg, gateFailureAttempts(issue.body) + 1);
      moveIssue(l, issue.slug, "blocked");
      recorder.finalize("blocked", msg);
      printRunOutcome({ status: "blocked", finalText: msg }, recorder);
      return EXIT.blocked;
    }
  }
  if (issue) {
    if (merged.mergeCommit) updateIssueMeta(l, issue.slug, { commit: merged.mergeCommit });
    if (issue.kind === "features" || issue.kind === "bugs") moveIssue(l, issue.slug, "done");
    else if (issue.kind === "ideas") moveIssue(l, issue.slug, "researched");
  }
  const text = `gates passed; ${commit ? `committed ${commit.slice(0, 12)}; ` : ""}merged ${branch} into main`;
  recorder.finalize("completed", undefined, text);
  printRunOutcome({ status: "completed", finalText: text }, recorder);
  return EXIT.completed;
}
