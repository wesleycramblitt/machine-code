/**
 * Mounts moved into the nested repo. A repo that still has the old
 * repo-root mounts.toml keeps working (read once), and the new location wins
 * when both exist.
 *
 * No network or provider calls. Run with: npm test
 */
import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { getExternalMounts } from "../dist/external/env.js";

const fakeHome = mkdtempSync(join(tmpdir(), "mc-machine-home-legacy-"));
process.env.MACHINE_CODE_HOME = fakeHome;

after(() => {
  delete process.env.MACHINE_CODE_HOME;
  rmSync(fakeHome, { recursive: true, force: true });
});

function mount(name, source) {
  return `[[mount]]\nname = "${name}"\nsource = "${source}"\n`;
}

describe("mounts.toml location", () => {
  it("reads the nested repo's .machine_code/mounts.toml", () => {
    const root = mkdtempSync(join(tmpdir(), "mc-mounts-new-"));
    const target = join(root, "sibling");
    try {
      mkdirSync(target);
      mkdirSync(join(root, ".machine_code"));
      writeFileSync(join(root, ".machine_code", "mounts.toml"), mount("a", target), "utf8");
      const result = getExternalMounts(root);
      assert.deepEqual(result.warnings, []);
      assert.equal(result.mounts.length, 1);
      assert.equal(result.mounts[0].source, target);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("still reads the legacy repo-root file when the new one is absent", () => {
    const root = mkdtempSync(join(tmpdir(), "mc-mounts-legacy-"));
    const target = join(root, "sibling");
    try {
      mkdirSync(target);
      writeFileSync(join(root, "mounts.toml"), mount("old", target), "utf8");
      const result = getExternalMounts(root);
      assert.equal(result.mounts.length, 1);
      assert.equal(result.mounts[0].name, "old");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("prefers the nested file over a leftover repo-root copy", () => {
    const root = mkdtempSync(join(tmpdir(), "mc-mounts-both-"));
    const legacy = join(root, "legacy");
    const current = join(root, "current");
    try {
      mkdirSync(legacy);
      mkdirSync(current);
      writeFileSync(join(root, "mounts.toml"), mount("shared", legacy), "utf8");
      mkdirSync(join(root, ".machine_code"));
      writeFileSync(join(root, ".machine_code", "mounts.toml"), mount("shared", current), "utf8");
      const result = getExternalMounts(root);
      assert.equal(result.mounts.length, 1);
      assert.equal(result.mounts[0].source, current);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
