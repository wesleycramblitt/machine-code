/**
 * A fork or resume replays a stored transcript. That transcript can contain a
 * system message from an earlier lifecycle, and replaying it hands the model
 * stale role/mode/tool instructions that shadow the run's resolved prompt
 * (observed: a PLAN-gated fork whose prompt still said AUTONOMOUS and hid the
 * ask tool the harness had registered). Only non-system messages carry.
 *
 * No network or provider calls. Run with: npm test
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { carryMessages } from "../dist/state/transcript.js";

describe("carryMessages", () => {
  it("drops a stored system message and keeps the conversation", () => {
    const messages = [
      { role: "system", content: "old prompt: AUTONOMOUS" },
      { role: "user", content: "do the thing" },
      { role: "assistant", content: "working" },
      { role: "toolResult", toolCallId: "t1", content: "ok" },
    ];
    assert.deepEqual(
      carryMessages(messages).map((m) => m.role),
      ["user", "assistant", "toolResult"],
    );
  });

  it("keeps assistant text that mentions a system prompt (role, not content)", () => {
    const messages = [
      { role: "assistant", content: "system prompt text quoted in prose" },
      { role: "user", content: "continue" },
    ];
    assert.equal(carryMessages(messages).length, 2);
  });

  it("leaves a transcript with no system message untouched", () => {
    const messages = [{ role: "user", content: "a" }, { role: "assistant", content: "b" }];
    assert.deepEqual(carryMessages(messages), messages);
  });
});
