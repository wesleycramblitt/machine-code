/**
 * A gate absent from gates.toml has nothing to run: it passes with a warning.
 * Configured gates run normally; unrelated gates are never skipped.
 *
 * No network or provider calls. Run with: npm test
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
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

function withGates(root, body) {
  mkdirSync(join(root, ".machine_code"), { recursive: true });
  writeFileSync(join(root, ".machine_code", "gates.toml"), body, "utf8");
}

describe("gates.toml resolution", () => {
  it("passes gate:build and gate:test with a warning when unconfigured", async () => {
    const root = mkdtempSync(join(tmpdir(), "mc-no-gates-"));
    try {
      const calls = [];
      const commands = new Map([
        ["gate:build", fakeSpec("gate:build", calls)],
        ["gate:test", fakeSpec("gate:test", calls)],
      ]);

      const result = await runGates([gate("gate:build"), gate("gate:test")], { root, commands });
      assert.equal(result.passed, true);
      assert.deepEqual(calls, []);
      assert.equal(result.results.length, 2);
      for (const entry of result.results) {
        assert.equal(entry.passed, true);
        assert.match(entry.warning, /no (build|test) command in gates\.toml/);
        assert.match(entry.output, /no (build|test) command in gates\.toml/);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("runs configured build/test gates", async () => {
    const root = mkdtempSync(join(tmpdir(), "mc-with-gates-"));
    try {
      withGates(root, '[gates]\nbuild = "make build"\ntest = "make test"\n');
      const calls = [];
      const commands = new Map([
        ["gate:build", fakeSpec("gate:build", calls)],
        ["gate:test", fakeSpec("gate:test", calls)],
      ]);

      const result = await runGates([gate("gate:build"), gate("gate:test")], { root, commands });
      assert.equal(result.passed, true);
      assert.deepEqual(calls, ["gate:build", "gate:test"]);
      for (const entry of result.results) assert.equal(entry.warning, undefined);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("does not skip an unrelated gate", async () => {
    const root = mkdtempSync(join(tmpdir(), "mc-other-gate-"));
    try {
      const calls = [];
      const commands = new Map([["custom:gate", fakeSpec("custom:gate", calls, true)]]);

      const result = await runGates([gate("custom:gate")], { root, commands });
      assert.deepEqual(calls, ["custom:gate"]);
      assert.equal(result.passed, false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
