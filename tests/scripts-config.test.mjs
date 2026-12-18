/**
 * allowed_scripts.toml is the Trust surface: listed scripts may run, unlisted
 * ones are blocked. Inline commands need an explicit name; path entries take
 * their name from the filename. Environment and `~` expand like mounts.
 *
 * No network or provider calls. Run with: npm test
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { expandPath, readScriptsConfig, resolveScriptPath, trustedScriptNames } from "../dist/scripts-config.js";

function repo(body) {
  const root = mkdtempSync(join(tmpdir(), "mc-scripts-cfg-"));
  mkdirSync(join(root, ".machine_code"), { recursive: true });
  writeFileSync(join(root, ".machine_code", "allowed_scripts.toml"), body, "utf8");
  return root;
}

describe("allowed_scripts.toml", () => {
  it("derives a name from a path and keeps inline commands named", () => {
    const root = repo(
      [
        "[[script]]",
        'path = "scripts/sync.sh"',
        'usage = "<branch> [--force]"',
        "",
        "[[script]]",
        'name = "quick-build"',
        'command = "make -j4"',
        "",
      ].join("\n"),
    );
    try {
      const { entries, warnings } = readScriptsConfig(root);
      assert.deepEqual(warnings, []);
      assert.deepEqual(entries, [
        { name: "sync", path: "scripts/sync.sh", usage: "<branch> [--force]" },
        { name: "quick-build", command: "make -j4" },
      ]);
      assert.deepEqual([...trustedScriptNames(root)].sort(), ["quick-build", "sync"]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("skips an unnamed inline command and an entry with both fields", () => {
    const root = repo(
      [
        "[[script]]",
        'command = "make"',
        "",
        "[[script]]",
        'name = "both"',
        'path = "scripts/x.sh"',
        'command = "make"',
        "",
      ].join("\n"),
    );
    try {
      const { entries, warnings } = readScriptsConfig(root);
      assert.deepEqual(entries, []);
      assert.equal(warnings.length, 2);
      assert.match(warnings[0], /inline command needs a name/);
      assert.match(warnings[1], /both path and command/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("treats a missing or malformed file as no trust, never a throw", () => {
    const empty = mkdtempSync(join(tmpdir(), "mc-scripts-none-"));
    try {
      assert.deepEqual(readScriptsConfig(empty).entries, []);
    } finally {
      rmSync(empty, { recursive: true, force: true });
    }
    const broken = repo("[[script]\nname =");
    try {
      const { entries, warnings } = readScriptsConfig(broken);
      assert.deepEqual(entries, []);
      assert.equal(warnings.length, 1);
    } finally {
      rmSync(broken, { recursive: true, force: true });
    }
  });

  it("expands ~ and $VAR and resolves relative paths against the repo", () => {
    process.env.MC_TEST_SCRIPTS = "/opt/tools";
    try {
      assert.equal(expandPath("$MC_TEST_SCRIPTS/run.sh"), "/opt/tools/run.sh");
      assert.equal(expandPath("${MC_TEST_SCRIPTS}/run.sh"), "/opt/tools/run.sh");
      const root = mkdtempSync(join(tmpdir(), "mc-scripts-path-"));
      try {
        assert.equal(resolveScriptPath(root, "scripts/a.sh"), join(root, "scripts", "a.sh"));
        assert.equal(resolveScriptPath(root, "/abs/b.sh"), "/abs/b.sh");
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    } finally {
      delete process.env.MC_TEST_SCRIPTS;
    }
  });
});
