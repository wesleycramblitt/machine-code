/**
 * A single tool result must not take the whole prompt. A broad search can
 * return megabytes; the transcript keeps the full text, the model gets a
 * bounded view.
 *
 * No network or provider calls. Run with: npm test
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { renderPromptMessages } from "../dist/context/render.js";

const state = {
  renderSymbols: () => "",
  renderWorkspace: () => "",
  renderBlock: () => "",
};

describe("prompt tool-result cap", () => {
  it("truncates one oversized tool result instead of sending megabytes", () => {
    const messages = [
      { role: "system", content: "sys" },
      { role: "user", content: "task" },
      {
        role: "assistant",
        content: [{ type: "toolCall", id: "c1", name: "inspect", arguments: { query: "MAR", regex: true } }],
      },
      {
        role: "toolResult",
        toolCallId: "c1",
        toolName: "inspect",
        isError: false,
        content: [{ type: "text", text: "x".repeat(500_000) }],
      },
    ];

    const out = renderPromptMessages(
      messages,
      state,
      undefined,
      undefined,
      undefined,
      undefined,
      0,
      0,
      undefined,
      undefined,
      48_000,
    );
    const text = JSON.stringify(out.messages);
    assert.ok(text.length < 100_000, `prompt was ${text.length} chars`);
    assert.match(text, /tool result truncated/);
  });
});
