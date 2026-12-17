/**
 * Only actionable issues may be a run's work item. Done, researched and
 * needs-human-review issues are context: attaching one would re-run or
 * re-merge work that already landed.
 *
 * No network or provider calls. Run with: npm test
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { issueActionable, writeIssue, findIssue, moveIssue } from "../dist/plan/issues.js";
import { layout } from "../dist/paths.js";
import { canEngineerRunIssue } from "../dist/cli/run.js";

describe("issueActionable", () => {
  it("accepts only statuses a run can work from", () => {
    for (const status of ["todo", "failed-gates", "failed-human-review"]) {
      assert.equal(issueActionable({ kind: "features", status }), true, status);
      assert.equal(issueActionable({ kind: "bugs", status }), true, status);
    }
    for (const status of ["done", "needs-human-review", "blocked"]) {
      assert.equal(issueActionable({ kind: "features", status }), false, status);
    }
    assert.equal(issueActionable({ kind: "ideas", status: "needs-research" }), true);
    assert.equal(issueActionable({ kind: "ideas", status: "researched" }), false);
    assert.equal(issueActionable({ kind: "ideas", status: "blocked" }), false);
    assert.equal(issueActionable({ kind: "references", status: "todo" }), true);
    assert.equal(issueActionable({ kind: "references", status: "done" }), false);
  });

  it("stops being actionable once an issue is done", () => {
    const root = mkdtempSync(join(tmpdir(), "mc-actionable-"));
    try {
      const l = layout(root);
      const created = writeIssue(l, {
        kind: "features",
        slug: "finish-me",
        prompt: "x".repeat(240),
        files: ["src/a.ts"],
      });
      assert.equal(issueActionable(created), true);
      const moved = moveIssue(l, "finish-me", "done");
      assert.ok(moved);
      assert.equal(issueActionable(findIssue(l, "finish-me")), false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("agrees with the engineer CLI guard", () => {
    for (const status of ["todo", "failed-gates", "failed-human-review"]) {
      assert.equal(canEngineerRunIssue(status), true, status);
    }
    for (const status of ["done", "needs-human-review"]) {
      assert.equal(canEngineerRunIssue(status), false, status);
    }
  });
});
