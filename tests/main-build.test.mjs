/**
 * The merge-time main build is the Makefile gate, never a project script.
 * A repo with no Makefile has nothing to run and passes with a warning; a
 * failing scripts/build.sh must not be executed by the harness.
 *
 * No network or provider calls. Run with: npm test
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { runMainBuild } from "../dist/commands/build.js";

describe("runMainBuild", () => {
  it("skips with a warning when there is no Makefile, without running scripts/build.sh", async () => {
    const root = mkdtempSync(join(tmpdir(), "mc-main-build-skip-"));
    try {
      const marker = join(root, "script-ran");
      mkdirSync(join(root, "scripts"));
      writeFileSync(
        join(root, "scripts", "build.sh"),
        `#!/bin/sh\ntouch ${JSON.stringify(marker)}\nexit 1\n`,
        "utf8",
      );

      const result = await runMainBuild(root);
      assert.equal(result.ok, true);
      assert.equal(result.skipped, true);
      assert.match(result.text, /skipped, no Makefile/);
      assert.equal(existsSync(marker), false, "scripts/build.sh must not run");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("runs the Makefile build target when it exists", async () => {
    const root = mkdtempSync(join(tmpdir(), "mc-main-build-pass-"));
    try {
      writeFileSync(join(root, "Makefile"), "build:\n\t@true\n", "utf8");
      const result = await runMainBuild(root);
      assert.equal(result.ok, true);
      assert.equal(result.skipped, undefined);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("fails when the Makefile build target fails", async () => {
    const root = mkdtempSync(join(tmpdir(), "mc-main-build-fail-"));
    try {
      writeFileSync(join(root, "Makefile"), "build:\n\t@false\n", "utf8");
      const result = await runMainBuild(root);
      assert.equal(result.ok, false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
