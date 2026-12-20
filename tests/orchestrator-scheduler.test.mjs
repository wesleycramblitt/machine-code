/**
 * Orchestrator dispatch rules.
 *
 * A researched idea is a finished architect artifact: every run attached to
 * it (failures included) is deprecated history. The orchestrator must not
 * re-dispatch it just because an old run ended `blocked`.
 *
 * Pure functions only — no network, providers, or filesystem.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { runnableIssues, orchestratorCounters, modelExhaustionRun } from "../dist/orchestration/scheduler.js";

function issue(slug, kind, status, extra = {}) {
  return {
    slug,
    kind,
    status,
    priority: "medium",
    files: [],
    depends: [],
    path: `.machine_code/issues/${slug}.md`,
    rel: `.machine_code/issues/${slug}.md`,
    ...extra,
  };
}

function run(id, itemId, status) {
  return { id, itemId, status };
}

describe("runnableIssues", () => {
  it("never dispatches a researched idea, even with old blocked runs in the ledger", () => {
    const idea = issue("old-idea", "ideas", "researched");
    const runs = [
      run("r1", "old-idea", "completed"),
      run("r2", "old-idea", "blocked"),
      run("r3", "old-idea", "cancelled"),
    ];
    assert.deepEqual(runnableIssues([idea], runs, ["r1", "r2", "r3"]), []);
  });

  it("dispatches an idea that still needs research once, then stops when it is researched", () => {
    const idea = issue("new-idea", "ideas", "needs-research");
    assert.deepEqual(runnableIssues([idea], [], []), [idea]);
    assert.deepEqual(runnableIssues([{ ...idea, status: "researched" }], [run("r1", "new-idea", "completed")], ["r1"]), []);
  });

  it("an old blocked run still frees an idea that went back to needs-research", () => {
    const idea = issue("retry-idea", "ideas", "needs-research");
    assert.deepEqual(
      runnableIssues([idea], [run("r1", "retry-idea", "blocked")], ["r1"]),
      [idea],
    );
  });

  it("never dispatches a blocked idea", () => {
    const idea = issue("dead-idea", "ideas", "blocked");
    assert.deepEqual(runnableIssues([idea], [run("r1", "dead-idea", "blocked")], ["r1"]), []);
  });

  it("an ext: dep points at a remote issue and is never a scheduling gate", () => {
    const dep = issue("consumer", "features", "todo", { depends: ["ext:outer-repo/some-feature"] });
    // The remote issue is not in this repo's issue set, so it is unknown here —
    // and an ext: address must be treated as non-blocking (resolved read-only
    // against the mounted repo, surfaced as cross-repo attention only).
    assert.deepEqual(runnableIssues([dep], [], []), [dep]);
  });

  it("an ext: dep cannot be locally satisfiable by a same-named local slug", () => {
    const dep = issue("consumer", "features", "todo", { depends: ["ext:repo/some-feature"] });
    // Even a local slug that happens to match the ext: slug text never counts:
    // the mount address is a full external coordinate, never a local edge.
    const local = issue("some-feature", "features", "done");
    assert.deepEqual(runnableIssues([dep, local], [], []), [dep]);
  });

  it("a non-ext depends slug still blocks when unsatisfied", () => {
    const dep = issue("consumer", "features", "todo", { depends: ["other-feature"] });
    const other = issue("other-feature", "features", "todo");
    assert.deepEqual(runnableIssues([dep, other], [], []), [other]);
  });

  it("blocked runs still count as hard failures for the health counters", () => {
    assert.deepEqual(
      orchestratorCounters([run("r1", "x", "blocked"), run("r2", "y", "running")]),
      { running: 1, awaiting: 0, failed: 1 },
    );
  });

  const at = (id, itemId, status, startedAt, extra = {}) => ({ id, itemId, status, startedAt, ...extra });

  it("parks a failed-gates issue whose latest run was blocked", () => {
    const feature = issue("stuck", "features", "failed-gates");
    const runs = [at("r1", "stuck", "blocked", "2026-12-20T10:00:00Z")];
    assert.deepEqual(runnableIssues([feature], runs, ["r1"]), []);
  });

  it("re-dispatches after a human moves the parked issue back to todo", () => {
    const feature = issue("stuck", "features", "todo");
    const runs = [at("r1", "stuck", "blocked", "2026-12-20T10:00:00Z")];
    assert.deepEqual(runnableIssues([feature], runs, ["r1"]), [feature]);
  });

  it("the latest run decides: a later completed run un-parks the issue", () => {
    const feature = issue("progressed", "features", "failed-gates");
    const runs = [
      at("r1", "progressed", "blocked", "2026-12-20T10:00:00Z"),
      at("r2", "progressed", "completed", "2026-12-20T10:05:00Z"),
    ];
    assert.deepEqual(runnableIssues([feature], runs, ["r1", "r2"]), [feature]);
  });

  it("model exhaustion is infrastructure and never parks an issue", () => {
    const feature = issue("unlucky", "features", "failed-gates");
    const runs = [at("r1", "unlucky", "blocked", "2026-12-20T10:00:00Z", { exhaustedModels: true })];
    assert.deepEqual(runnableIssues([feature], runs, ["r1"]), [feature]);
  });

  it("does not park a failed-gates issue that has no runs yet", () => {
    const feature = issue("fresh", "features", "failed-gates");
    assert.deepEqual(runnableIssues([feature], [], []), [feature]);
  });
});

describe("modelExhaustionRun", () => {
  const exhausted = (id) => ({ id, exhaustedModels: true, status: "failed" });

  it("finds an orchestrator run that exhausted every model", () => {
    assert.equal(modelExhaustionRun([run("r1", "x", "failed"), exhausted("r2")], ["r1", "r2"])?.id, "r2");
  });

  it("ignores runs outside the ledger and ordinary failures", () => {
    assert.equal(modelExhaustionRun([exhausted("r2")], ["r1"]), undefined);
    assert.equal(modelExhaustionRun([run("r2", "x", "failed")], ["r2"]), undefined);
  });

  it("does not re-trigger on an exhaustion that already stopped the orchestrator", () => {
    assert.equal(modelExhaustionRun([exhausted("r2")], ["r2"], ["r2"]), undefined);
    assert.equal(
      modelExhaustionRun([exhausted("r2"), exhausted("r3")], ["r2", "r3"], ["r2"])?.id,
      "r3",
    );
  });
});
