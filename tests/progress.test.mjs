/**
 * Progress accounting is per role: progressActions names the actions a role
 * actually takes, so a wrong-tool message never tells it to use a tool it
 * does not have. There are no progress nudges: the model's context, tools,
 * and repo state are the steering.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { progressActions } from "../dist/context/progress.js";

const engineer = {
  progressTools: ["edit", "write", "finish"],
  progressCommands: [],
};

const architect = {
  progressTools: ["command", "ask", "finish"],
  progressCommands: ["issue:create", "issue:update"],
};

describe("progressActions", () => {
  it("names the engineer's real actions", () => {
    const text = progressActions(engineer);
    assert.match(text, /edit a file/);
    assert.match(text, /write a file/);
    assert.doesNotMatch(text, /finish/);
  });

  it("names the architect's curation commands, not generic commands", () => {
    const text = progressActions(architect);
    assert.match(text, /issue:create/);
    assert.match(text, /issue:update/);
    assert.match(text, /ask the user/);
  });
});
