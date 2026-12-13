/**
 * The inspect tool must not silently pretend to search the reference store.
 * `target:"references"` was a legacy alias that mapped to a normal symbol
 * query; a model asking for references got a symbol result and retried with
 * different shapes. It now names the real reference command instead.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { inspectTool } from "../dist/tools/inspect.js";

describe("inspect legacy target", () => {
  it("redirects reference-store search instead of returning a symbol result", async () => {
    const root = mkdtempSync(join(tmpdir(), "mc-inspect-target-"));
    try {
      const tool = inspectTool({ root });
      const out = await tool.execute(
        "t1",
        { query: "resolveExternalRead", target: "references" },
        new AbortController().signal,
      );
      assert.equal(out.isError, true);
      const text = out.content.map((part) => part.text ?? "").join("\n");
      assert.match(text, /does not search the reference store/);
      assert.match(text, /reference:find/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
