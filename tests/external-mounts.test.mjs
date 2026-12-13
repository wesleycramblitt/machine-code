/**
 * External mount descriptors live in the repo-root `external/` directory.
 * `.external/` is only a deprecated fallback for repos created before the
 * visible directory existed.
 *
 * No network or provider calls. Run with: npm test
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { getExternalMounts } from "../dist/external/env.js";

function descriptor(name, source, description = "test mount") {
  return `source: ${source}\nname: ${name}\ndescription: ${description}\n`;
}

describe("getExternalMounts", () => {
  it("reads the visible external/ directory", () => {
    const root = mkdtempSync(join(tmpdir(), "mc-external-"));
    try {
      const source = join(root, "source.txt");
      writeFileSync(source, "body\n", "utf8");
      mkdirSync(join(root, "external"));
      writeFileSync(join(root, "external", "repo.md"), descriptor("other-repo", source), "utf8");

      const result = getExternalMounts(root);
      assert.deepEqual(result.warnings, []);
      assert.equal(result.mounts.length, 1);
      assert.equal(result.mounts[0].name, "other-repo");
      assert.equal(result.mounts[0].source, source);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("still reads .external/ but warns that it is deprecated", () => {
    const root = mkdtempSync(join(tmpdir(), "mc-external-legacy-"));
    try {
      const source = join(root, "source.txt");
      writeFileSync(source, "body\n", "utf8");
      mkdirSync(join(root, ".external"));
      writeFileSync(join(root, ".external", "legacy.md"), descriptor("legacy", source), "utf8");

      const result = getExternalMounts(root);
      assert.equal(result.mounts.length, 1);
      assert.equal(result.mounts[0].name, "legacy");
      assert.ok(result.warnings.some((warning) => /\.external\/ is deprecated/.test(warning)));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("accepts a folder mount with a .machine_code tree", () => {
    const root = mkdtempSync(join(tmpdir(), "mc-external-folder-"));
    try {
      const source = join(root, "other-repo");
      mkdirSync(join(source, ".machine_code"), { recursive: true });
      mkdirSync(join(root, "external"));
      writeFileSync(join(root, "external", "folder.md"), descriptor("folder", source), "utf8");

      const result = getExternalMounts(root);
      assert.equal(result.mounts.length, 1);
      assert.equal(result.mounts[0].isFolder, true);
      assert.equal(result.mounts[0].machineCodePresent, true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
