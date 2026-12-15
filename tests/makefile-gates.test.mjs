/**
 * A repo without a Makefile cannot fail a build/test gate: there is nothing
 * to run. Those gates pass with a warning; other make targets (clean) still
 * run normally.
 *
 * No network or provider calls. Run with: npm test
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { runGates } from "../dist/verify.js";

function fakeSpec(name, calls, isError = false) {
  return {
    name,
    description: "",
    binary: "true",
    args: () => [],
    schema: {},
    readonly: false,
    timeoutMs: 1_000,
    handler: async () => {
      calls.push(name);
      return { text: `${name} ran`, isError };
    },
  };
}

function gate(command) {
  return { command, args: {}, required: true };
}

describe("build/test gates without a Makefile", () => {
  it("passes make:build and make:test with a warning and does not run them", async () => {
    const root = mkdtempSync(join(tmpdir(), "mc-no-makefile-"));
    try {
      const calls = [];
      const commands = new Map([
        ["make:build", fakeSpec("make:build", calls)],
        ["make:test", fakeSpec("make:test", calls)],
      ]);

      const result = await runGates([gate("make:build"), gate("make:test")], { root, commands });
      assert.equal(result.passed, true);
      assert.deepEqual(calls, []);
      assert.equal(result.results.length, 2);
      for (const entry of result.results) {
        assert.equal(entry.passed, true);
        assert.match(entry.warning, /skipped, no Makefile/);
        assert.match(entry.output, /skipped, no Makefile/);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("runs build/test gates when a Makefile exists", async () => {
    const root = mkdtempSync(join(tmpdir(), "mc-with-makefile-"));
    try {
      writeFileSync(join(root, "Makefile"), "build:\n\ttrue\n", "utf8");
      const calls = [];
      const commands = new Map([
        ["make:build", fakeSpec("make:build", calls)],
        ["make:test", fakeSpec("make:test", calls)],
      ]);

      const result = await runGates([gate("make:build"), gate("make:test")], { root, commands });
      assert.equal(result.passed, true);
      assert.deepEqual(calls, ["make:build", "make:test"]);
      for (const entry of result.results) assert.equal(entry.warning, undefined);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("does not skip a non-build make target", async () => {
    const root = mkdtempSync(join(tmpdir(), "mc-no-makefile-clean-"));
    try {
      const calls = [];
      const commands = new Map([["make:clean", fakeSpec("make:clean", calls, true)]]);

      const result = await runGates([gate("make:clean")], { root, commands });
      assert.deepEqual(calls, ["make:clean"]);
      assert.equal(result.passed, false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
