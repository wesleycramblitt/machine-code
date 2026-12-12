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

  it("features and bugs keep their failed-work retry ladder", () => {
    const feature = issue("feature", "features", "failed-gates");
    const bug = issue("bug", "bugs", "todo");
    const runs = [run("r1", "feature", "blocked")];
    assert.deepEqual(runnableIssues([feature, bug], runs, ["r1"]), [bug, feature]);
  });

  it("blocked runs still count as hard failures for the health counters", () => {
    assert.deepEqual(
      orchestratorCounters([run("r1", "x", "blocked"), run("r2", "y", "running")]),
      { running: 1, awaiting: 0, failed: 1 },
    );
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
