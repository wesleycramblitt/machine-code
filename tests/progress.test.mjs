/**
 * Progress accounting is per role. An engineer advances by editing a file; an
 * architect advances by creating or updating an issue. Notes, plans, and reads
 * are bookkeeping for every role and must not reset the nudge streak.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";

import {
  isMaterialProgress,
  progressNudge,
  repeatReadNudge,
} from "../dist/context/progress.js";

const engineer = {
  progressTools: ["edit", "write", "finish"],
  progressCommands: [],
  maxIdleTurns: 12,
};

const architect = {
  progressTools: ["command", "ask", "finish"],
  progressCommands: ["issue:create", "issue:update"],
  maxIdleTurns: 15,
  nudge:
    "No material curation progress in {streak} turns. Advance now: {actions}, or call `finish`.",
};

const reference = {
  progressTools: ["command", "finish"],
  progressCommands: ["reference:write", "reference:reindex"],
  maxIdleTurns: 15,
};

function call(name, args) {
  return args === undefined ? { name } : { name, arguments: args };
}

describe("isMaterialProgress", () => {
  it("engineer counts edits, writes, and finish", () => {
    for (const name of ["edit", "write", "finish"]) {
      assert.equal(isMaterialProgress([call(name)], engineer), true);
    }
  });

  it("engineer does not count reads or bookkeeping", () => {
    for (const name of ["inspect", "context", "command", "glob"]) {
      assert.equal(isMaterialProgress([call(name)], engineer), false);
    }
    assert.equal(isMaterialProgress([], engineer), false);
  });

  it("architect counts issue:create and issue:update, not reads", () => {
    assert.equal(
      isMaterialProgress([call("command", { action: "run", name: "issue:create" })], architect),
      true,
    );
    assert.equal(
      isMaterialProgress([call("command", { action: "run", name: "issue:update" })], architect),
      true,
    );
    assert.equal(isMaterialProgress([call("ask")], architect), true);
    assert.equal(isMaterialProgress([call("finish")], architect), true);
    for (const name of ["inspect", "context", "glob", "issue:show", "issue:list"]) {
      assert.equal(
        isMaterialProgress([call("command", { action: "run", name })], architect),
        false,
      );
    }
  });

  it("reference counts only configured store writes", () => {
    assert.equal(
      isMaterialProgress([call("command", { action: "run", name: "reference:write" })], reference),
      true,
    );
    assert.equal(
      isMaterialProgress([call("command", { action: "run", name: "reference:read" })], reference),
      false,
    );
  });

  it("does not count a completed plan step for any role", () => {
    const plan = call("context", { action: "plan", steps: [{ done: true }] });
    assert.equal(isMaterialProgress([plan], engineer), false);
    assert.equal(isMaterialProgress([plan], architect), false);
  });
});

describe("progress nudges", () => {
  it("names a read-only lapse and names the role's real action", () => {
    const text = progressNudge(21, architect);
    assert.match(text, /21 turns/);
    assert.match(text, /issue:create/);
    assert.match(text, /issue:update/);
    assert.doesNotMatch(text, /edit the file/);
  });

  it("engineer nudge suggests an edit", () => {
    const text = progressNudge(3, engineer);
    assert.match(text, /edit a file/);
  });

  it("intercepts a repeated query by handle instead of suggesting another read", () => {
    const text = repeatReadNudge(9, "src/A.java:1-200", "evabcd", architect);
    assert.match(text, /same inspect call 9 times/);
    assert.match(text, /evabcd/);
    assert.match(text, /issue:create/);
    assert.doesNotMatch(text, /re-inspect|re-read the range/i);
  });
});
