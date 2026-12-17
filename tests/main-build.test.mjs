/**
 * The merge-time main build is `gate:build`, whose shell text comes from
 * .machine_code/gates.toml — never a Makefile or a project script. A repo with
 * no build command has nothing to run and passes with a warning; a failing
 * scripts/build.sh must not be executed by the harness.
 *
 * No network or provider calls. Run with: npm test
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { runMainBuild } from "../dist/commands/build.js";

function gates(root, build) {
  mkdirSync(join(root, ".machine_code"), { recursive: true });
  writeFileSync(join(root, ".machine_code", "gates.toml"), `[gates]\nbuild = ${JSON.stringify(build)}\n`, "utf8");
}

describe("runMainBuild", () => {
  it("skips with a warning when gates.toml has no build, without running scripts/build.sh", async () => {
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
      assert.match(result.text, /no build command in gates\.toml/);
      assert.equal(existsSync(marker), false, "scripts/build.sh must not run");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("runs the configured build command when it exists", async () => {
    const root = mkdtempSync(join(tmpdir(), "mc-main-build-pass-"));
    try {
      gates(root, "true");
      const result = await runMainBuild(root);
      assert.equal(result.ok, true);
      assert.equal(result.skipped, undefined);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("fails when the configured build command fails", async () => {
    const root = mkdtempSync(join(tmpdir(), "mc-main-build-fail-"));
    try {
      gates(root, "false");
      const result = await runMainBuild(root);
      assert.equal(result.ok, false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
