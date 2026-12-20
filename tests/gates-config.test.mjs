/**
 * gates.toml is written by models as often as by humans, and models reliably
 * produce `[build] command = "..."` instead of the canonical
 * `[gates] build = "..."`. Both shapes must read, or a repo that visibly
 * declares a build gate reports "gates.toml declares no [gates]" and every
 * acceptance-checked issue:create is rejected.
 *
 * No network or provider calls. Run with: npm test
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { gateCommand, gateKeys, hasGate, readGatesConfig } from "../dist/gates-config.js";

function repoWith(gatesToml) {
  const root = mkdtempSync(join(tmpdir(), "mc-gates-"));
  mkdirSync(join(root, ".machine_code"), { recursive: true });
  writeFileSync(join(root, ".machine_code", "gates.toml"), gatesToml, "utf8");
  return root;
}

describe("gates.toml shapes", () => {
  it("reads the canonical [gates] table", () => {
    const root = repoWith(`[gates]\nbuild = "npm run build"\ntest = "npm test"\n`);
    try {
      assert.deepEqual(gateKeys(root), ["build", "test"]);
      assert.equal(gateCommand(root, "build"), "npm run build");
      assert.equal(hasGate(root, "test"), true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("reads the agent-written [build] command shape", () => {
    const root = repoWith(`[build]\ncommand = "python3 -m py_compile src/*.py"\n\n[test]\ncommand = "pytest -q"\n`);
    try {
      assert.deepEqual(gateKeys(root), ["build", "test"]);
      assert.equal(gateCommand(root, "build"), "python3 -m py_compile src/*.py");
      assert.equal(gateCommand(root, "test"), "pytest -q");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("reads [gates.<key>] command nesting", () => {
    const root = repoWith(`[gates.build]\ncommand = "cargo build"\n`);
    try {
      assert.deepEqual(gateKeys(root), ["build"]);
      assert.equal(gateCommand(root, "build"), "cargo build");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("prefers [gates] over a duplicate top-level table and ignores non-gate tables", () => {
    const root = repoWith(
      `[gates]\nbuild = "canonical build"\n\n[build]\ncommand = "shadowed build"\n\n[settings]\nretries = 3\n`,
    );
    try {
      assert.deepEqual(gateKeys(root), ["build"]);
      assert.equal(gateCommand(root, "build"), "canonical build");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("a top-level table without a string command is not a gate", () => {
    const root = repoWith(`[build]\ncommand = ["not", "shell"]\n`);
    try {
      assert.deepEqual(readGatesConfig(root), {});
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("a malformed file degrades to no gates", () => {
    const root = repoWith(`[gates\nbuild = "broken"\n`);
    try {
      assert.deepEqual(readGatesConfig(root), {});
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
