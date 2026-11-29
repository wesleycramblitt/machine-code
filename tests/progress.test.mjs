/**
 * Progress accounting: only edits, writes, and finishes count. Notes, plan
 * updates, and reads are bookkeeping and must not reset the nudge streak.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { isMaterialProgress, progressNudge, repeatReadNudge } from "../dist/context/progress.js";

describe("isMaterialProgress", () => {
  it("counts only changes and finish", () => {
    for (const name of ["edit", "write", "finish"]) {
      assert.equal(isMaterialProgress([{ name }]), true);
    }
  });

  it("does not count reads or bookkeeping", () => {
    for (const name of ["inspect", "context", "command", "glob"]) {
      assert.equal(isMaterialProgress([{ name }]), false);
    }
    assert.equal(isMaterialProgress([]), false);
  });

  it("does not count a completed plan step", () => {
    assert.equal(isMaterialProgress([{ name: "context", args: { action: "plan", steps: [{ done: true }] } }]), false);
  });
});

describe("progress nudges", () => {
  it("names the lapse and rejects bookkeeping as progress", () => {
    const text = progressNudge(21);
    assert.match(text, /21 turns since the last edit, write, or finish/);
    assert.match(text, /Notes and plan updates are bookkeeping/);
  });

  it("intercepts a repeated query by handle instead of suggesting another read", () => {
    const text = repeatReadNudge(9, "src/A.java:1-200", "evabcd");
    assert.match(text, /same inspect call 9 times/);
    assert.match(text, /evabcd/);
    assert.match(text, /edit the file or call finish/);
    assert.doesNotMatch(text, /re-inspect|re-read the range/i);
  });
});
