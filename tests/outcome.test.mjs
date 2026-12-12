/**
 * Outcome summaries must describe the run's final state, not an earlier
 * attempt. A resumed run keeps its old events; a completed run that once hit
 * the turn cap must still report "completed", while a run that actually
 * stopped on the cap must report "turn-cap".
 *
 * No network or provider calls. Run with: npm test
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { summarizeRun } from "../dist/state/outcome.js";

function summary(status) {
  return {
    agent: "engineer",
    status,
    request: "Implement the thing",
    turns: 66,
    modelCalls: 67,
    usage: {
      input: 1,
      output: 1,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 2,
      contextChars: 4,
      contextTokens: 1,
      peakContextChars: 4,
      peakContextTokens: 1,
    },
    cost: { actual: 0.01, estimated: 0 },
  };
}

const turnCap = { t: "2026-12-12T20:38:12.959Z", type: "turn_cap", turns: 60 };

describe("summarizeRun stop reason", () => {
  it("reports completed after a capped run is resumed and finished", () => {
    const outcome = summarizeRun({ summary: summary("completed"), events: [turnCap] });
    assert.equal(outcome.stopReason, "completed");
    assert.match(outcome.headline, /Completed/);
    assert.match(outcome.text, /Work: 66 turn\(s\)/);
    assert.doesNotMatch(outcome.text, /did not finish cleanly/);
  });

  it("still reports the turn cap when the run stopped there", () => {
    const outcome = summarizeRun({ summary: summary("blocked"), events: [turnCap] });
    assert.equal(outcome.stopReason, "turn-cap");
    assert.match(outcome.headline, /turn cap \(60\)/);
  });
});
