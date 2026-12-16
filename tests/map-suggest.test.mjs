/**
 * Suggested hints must survive symbol names that collide with Object
 * prototype properties (`toString`, `constructor`, `valueOf`): a plain
 * `via[name]` lookup returns an inherited function, not a token array.
 *
 * No network or provider calls. Run with: npm test
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { buildRepoMap } from "../dist/map/deterministic.js";
import { suggestHints } from "../dist/map/suggest.js";

describe("suggestHints", () => {
  it("returns token arrays for prototype-named symbols", async () => {
    const root = mkdtempSync(join(tmpdir(), "mc-suggest-"));
    try {
      mkdirSync(join(root, "src"));
      writeFileSync(
        join(root, "src", "widget.js"),
        "function toString() { return 'widget'; }\nfunction valueOf() { return 1; }\nfunction constructor() {}\n",
        "utf8",
      );
      const { map } = await buildRepoMap(root);
      const hints = suggestHints({ map, request: "widget.js", repoRoot: root, limit: 3 });
      assert.ok(Array.isArray(hints));
      for (const hint of hints) {
        for (const symbol of hint.symbols) {
          assert.ok(Array.isArray(symbol.via), `${symbol.name} via must be an array`);
        }
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
