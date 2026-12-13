/**
 * Repeat guards: the same semantic inspect read is recognized even when the
 * model labels it with a different legacy target, and different edit bodies
 * are not collapsed into the same failed call.
 *
 * No network or provider calls. Run with: npm test
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { failedToolCallKey } from "../dist/loop.js";

describe("failedToolCallKey", () => {
  it("canonicalizes inspect target/name noise", () => {
    const references = failedToolCallKey("inspect", {
      query: "resolveExternalRead",
      target: "references",
      path: "src/tools/index.ts",
      detail: "full",
    });
    const symbol = failedToolCallKey("inspect", {
      query: "resolveExternalRead",
      target: "symbol",
      name: "resolveExternalRead",
      path: "src/tools/index.ts",
      detail: "full",
    });
    assert.equal(references, symbol);
  });

  it("keeps different edit arguments distinct", () => {
    const noop = failedToolCallKey("edit", { path: "a.ts", oldString: "x", newString: "x" });
    const change = failedToolCallKey("edit", { path: "a.ts", oldString: "x", newString: "y" });
    assert.notEqual(noop, change);
  });
});
