/**
 * The runner-owned sync gate is hidden from agents, so every gate path must
 * add it explicitly. Regates used the plain registry and failed a blocked run
 * with "unknown command: vcs:sync" in 0ms.
 *
 * No network or provider calls. Run with: npm test
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { allCommands } from "../dist/commands/registry.js";
import { gateCommandMap } from "../dist/verify.js";
import { layout } from "../dist/paths.js";

describe("gate command map", () => {
  it("adds the runner-owned sync gate that agent maps hide", () => {
    const root = mkdtempSync(join(tmpdir(), "mc-gate-map-"));
    try {
      const l = layout(root);
      assert.equal(allCommands(l).has("vcs:sync"), false);
      const gates = gateCommandMap(l);
      assert.equal(gates.has("vcs:sync"), true);
      assert.equal(gates.get("vcs:sync")?.name, "vcs:sync");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
