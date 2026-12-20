/**
 * A failed architect run parks an idea in ideas/blocked/. The documented
 * recovery is "a human moves it back to needs-research to retry it" — but the
 * CLI refused `issue unblock` for ideas and the TUI hid the unblock key, so the
 * idea was stranded. Starting a run turned it into reference context instead.
 *
 * No network or provider calls. Run with: npm test
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { findIssue, humanRunnableIssue, issueActionable, legalStatus, moveIssue, writeIssue } from "../dist/plan/issues.js";
import { layout } from "../dist/paths.js";
import { cmdIssue } from "../dist/cli/issues.js";

describe("blocked idea recovery", () => {
  it("unblocks an idea back to needs-research and can block it again", async () => {
    const root = mkdtempSync(join(tmpdir(), "mc-blocked-idea-"));
    const home = mkdtempSync(join(tmpdir(), "mc-blocked-home-"));
    const previousCwd = process.cwd();
    const previousHome = process.env.MACHINE_CODE_HOME;
    try {
      process.chdir(root);
      process.env.MACHINE_CODE_HOME = home;
      const l = layout(root);
      writeIssue(l, {
        kind: "ideas",
        slug: "stuck-idea",
        prompt: "Research this idea but the architect run failed.",
      });
      assert.equal(moveIssue(l, "stuck-idea", "blocked")?.status, "blocked");
      assert.equal(findIssue(l, "stuck-idea")?.status, "blocked");
      // Orchestration must still leave blocked issues alone; only a human
      // retry (CLI --item / TUI n) may work from blocked.
      assert.equal(issueActionable({ kind: "ideas", status: "blocked" }), false);
      assert.equal(humanRunnableIssue({ kind: "ideas", status: "blocked" }), true);
      assert.equal(humanRunnableIssue({ kind: "features", status: "blocked" }), true);
      // Done/researched stay context-only even for a human-started run.
      assert.equal(humanRunnableIssue({ kind: "ideas", status: "researched" }), false);
      assert.equal(humanRunnableIssue({ kind: "features", status: "done" }), false);
      assert.equal(legalStatus("ideas", "needs-research"), true);

      const unblocked = await cmdIssue(["unblock", "stuck-idea"]);
      assert.equal(unblocked, 0);
      assert.equal(findIssue(l, "stuck-idea")?.status, "needs-research");

      const blocked = await cmdIssue(["block", "stuck-idea"]);
      assert.equal(blocked, 0);
      assert.equal(findIssue(l, "stuck-idea")?.status, "blocked");
    } finally {
      process.chdir(previousCwd);
      if (previousHome === undefined) delete process.env.MACHINE_CODE_HOME;
      else process.env.MACHINE_CODE_HOME = previousHome;
      rmSync(root, { recursive: true, force: true });
      rmSync(home, { recursive: true, force: true });
    }
  });
});
