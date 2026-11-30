/**
 * Explicit `run --item` is a human override for blocked issues; the
 * orchestrator's queue still treats blocked as non-dispatchable.
 * Run with: npm test
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { canEngineerRunIssue } from "../dist/cli/run.js";
import { ENGINEER_WORK_STATUSES } from "../dist/plan/issues.js";

describe("canEngineerRunIssue", () => {
  it("allows the normal work statuses", () => {
    for (const status of ENGINEER_WORK_STATUSES) {
      assert.equal(canEngineerRunIssue(status), true, status);
    }
  });

  it("allows an explicit run on a blocked issue", () => {
    assert.equal(canEngineerRunIssue("blocked"), true);
  });

  it("still refuses done and research statuses", () => {
    for (const status of ["done", "needs-research", "researched", "needs-human-review"]) {
      assert.equal(canEngineerRunIssue(status), false, status);
    }
  });

  it("does not make blocked dispatchable by the orchestrator", () => {
    assert.equal(ENGINEER_WORK_STATUSES.includes("blocked"), false);
  });
});
