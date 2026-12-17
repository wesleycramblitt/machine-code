/**
 * Custom gates: every `[gates]` key in gates.toml becomes `gate:<key>`, so an
 * issue can name its own (lint, typecheck, …) in `acceptance:`.
 *
 * No network or provider calls. Run with: npm test
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { gateCommand, gateKeys, readGatesConfig } from "../dist/gates-config.js";
import { allCommands } from "../dist/commands/registry.js";
import { layout } from "../dist/paths.js";
import { runGates } from "../dist/verify.js";

function repo(body) {
  const root = mkdtempSync(join(tmpdir(), "mc-custom-gates-"));
  mkdirSync(join(root, ".machine_code"), { recursive: true });
  writeFileSync(join(root, ".machine_code", "gates.toml"), body, "utf8");
  return root;
}

describe("custom gates", () => {
  it("reads every key, not just build/test", () => {
    const root = repo(
      [
        "[gates]",
        'build = "npm run build"',
        'test = "npm test"',
        'lint = "npm run lint"',
        'types = "npx tsc --noEmit"',
        'empty = ""',
        "",
      ].join("\n"),
    );
    try {
      assert.deepEqual(gateKeys(root), ["build", "test", "lint", "types"]);
      assert.equal(gateCommand(root, "lint"), "npm run lint");
      assert.equal(gateCommand(root, "empty"), undefined);
      assert.equal(readGatesConfig(root).types, "npx tsc --noEmit");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("registers gate:<key> commands for configured custom gates", () => {
    const root = repo('[gates]\nbuild = "true"\nlint = "true"\n');
    try {
      const commands = allCommands(layout(root));
      assert.ok(commands.has("gate:build"));
      assert.ok(commands.has("gate:test"), "build/test always resolve so they can skip");
      assert.ok(commands.has("gate:lint"), "custom gate from gates.toml");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("runs a custom gate and skips an unconfigured one", async () => {
    const root = repo('[gates]\nlint = "echo lint-ok"\n');
    try {
      const commands = allCommands(layout(root));
      const ran = await runGates([{ command: "gate:lint", args: {}, required: true }], {
        root,
        repoRoot: root,
        commands,
      });
      assert.equal(ran.passed, true);
      assert.match(ran.results[0].output, /lint-ok/);
      assert.equal(ran.results[0].warning, undefined);

      const skipped = await runGates([{ command: "gate:typecheck", args: {}, required: true }], {
        root,
        repoRoot: root,
        commands,
      });
      assert.equal(skipped.passed, true);
      assert.match(skipped.results[0].warning, /skipped, no typecheck command in gates\.toml/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("fails a custom gate whose command fails", async () => {
    const root = repo('[gates]\nlint = "echo bad; exit 3"\n');
    try {
      const commands = allCommands(layout(root));
      const result = await runGates([{ command: "gate:lint", args: {}, required: true }], {
        root,
        repoRoot: root,
        commands,
      });
      assert.equal(result.passed, false);
      assert.match(result.results[0].output, /bad/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
