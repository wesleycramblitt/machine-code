/**
 * External mount descriptors live in the repo-root `external/` directory.
 * The old hidden `.external/` directory is ignored.
 *
 * No network or provider calls. Run with: npm test
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { getExternalMounts } from "../dist/external/env.js";

function descriptor(source, description = "test mount") {
  return `source: ${source}\ndescription: ${description}\n`;
}

describe("getExternalMounts", () => {
  it("reads the visible external/ directory", () => {
    const root = mkdtempSync(join(tmpdir(), "mc-external-"));
    try {
      const source = join(root, "source.txt");
      writeFileSync(source, "body\n", "utf8");
      mkdirSync(join(root, "external"));
      writeFileSync(join(root, "external", "other-repo.md"), descriptor(source), "utf8");

      const result = getExternalMounts(root);
      assert.deepEqual(result.warnings, []);
      assert.equal(result.mounts.length, 1);
      assert.equal(result.mounts[0].name, "other-repo");
      assert.equal(result.mounts[0].source, source);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("uses the file name as the mount name and ignores a stale name: line", () => {
    const root = mkdtempSync(join(tmpdir(), "mc-external-filename-"));
    try {
      const source = join(root, "source.txt");
      writeFileSync(source, "body\n", "utf8");
      mkdirSync(join(root, "external"));
      writeFileSync(
        join(root, "external", "platform.md"),
        `source: ${source}\nname: old-name\ndescription: test\n`,
        "utf8",
      );

      const result = getExternalMounts(root);
      assert.equal(result.mounts.length, 1);
      assert.equal(result.mounts[0].name, "platform");
      assert.ok(result.warnings.some((warning) => /name ignored \(old-name\)/.test(warning)));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("skips a descriptor whose file name is not a slug", () => {
    const root = mkdtempSync(join(tmpdir(), "mc-external-invalid-"));
    try {
      const source = join(root, "source.txt");
      writeFileSync(source, "body\n", "utf8");
      mkdirSync(join(root, "external"));
      writeFileSync(join(root, "external", "bad name.md"), descriptor(source), "utf8");

      const result = getExternalMounts(root);
      assert.deepEqual(result.mounts, []);
      assert.ok(result.warnings.some((warning) => /bad mount name/.test(warning)));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("ignores the old hidden .external/ directory", () => {
    const root = mkdtempSync(join(tmpdir(), "mc-external-legacy-"));
    try {
      const source = join(root, "source.txt");
      writeFileSync(source, "body\n", "utf8");
      mkdirSync(join(root, ".external"));
      writeFileSync(join(root, ".external", "legacy.md"), descriptor(source), "utf8");

      const result = getExternalMounts(root);
      assert.deepEqual(result.mounts, []);
      assert.deepEqual(result.warnings, []);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("accepts a readonly folder without .machine_code", () => {
    const root = mkdtempSync(join(tmpdir(), "mc-external-plain-folder-"));
    try {
      const source = join(root, "plain-folder");
      mkdirSync(source, { recursive: true });
      mkdirSync(join(root, "external"));
      writeFileSync(join(root, "external", "plain.md"), descriptor(source), "utf8");

      const result = getExternalMounts(root);
      assert.deepEqual(result.warnings, []);
      assert.equal(result.mounts.length, 1);
      assert.equal(result.mounts[0].isFolder, true);
      assert.equal(result.mounts[0].machineCodePresent, false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("expands a quoted tilde source", () => {
    const home = process.env.HOME;
    assert.ok(home);
    const name = `mc-tilde-${Date.now()}`;
    const target = join(home, name);
    const root = mkdtempSync(join(tmpdir(), "mc-external-tilde-"));
    try {
      mkdirSync(target, { recursive: true });
      mkdirSync(join(root, "external"));
      writeFileSync(
        join(root, "external", "tilde.md"),
        `source: "~/${name}"\ndescription: tilde\n`,
        "utf8",
      );

      const result = getExternalMounts(root);
      assert.deepEqual(result.warnings, []);
      assert.equal(result.mounts.length, 1);
      assert.equal(result.mounts[0].source, target);
      assert.equal(result.mounts[0].isFolder, true);
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(target, { recursive: true, force: true });
    }
  });

  it("expands a source from the repo .env", () => {
    const root = mkdtempSync(join(tmpdir(), "mc-external-env-"));
    const varName = `MC_EXT_TEST_${Date.now()}`;
    try {
      const target = join(root, "from-env");
      mkdirSync(target, { recursive: true });
      writeFileSync(join(root, ".env"), `${varName}=${target}\n`, "utf8");
      mkdirSync(join(root, "external"));
      writeFileSync(
        join(root, "external", "env-mount.md"),
        `source: $${varName}\ndescription: env\n`,
        "utf8",
      );

      const result = getExternalMounts(root);
      assert.deepEqual(result.warnings, []);
      assert.equal(result.mounts.length, 1);
      assert.equal(result.mounts[0].source, target);
    } finally {
      delete process.env[varName];
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("reports a relative source with a short message", () => {
    const root = mkdtempSync(join(tmpdir(), "mc-external-relative-"));
    try {
      mkdirSync(join(root, "external"));
      writeFileSync(join(root, "external", "rel.md"), "source: relative/path\n", "utf8");

      const result = getExternalMounts(root);
      assert.equal(result.mounts.length, 0);
      assert.ok(
        result.warnings.some((warning) => /source not absolute \(relative\/path\)/.test(warning)),
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("expands fullwidth, spaced, and zero-width tilde sources", () => {
    const home = process.env.HOME;
    assert.ok(home);
    const name = `mc-tilde-lookalike-${Date.now()}`;
    const target = join(home, name);
    const root = mkdtempSync(join(tmpdir(), "mc-external-lookalike-"));
    try {
      mkdirSync(target, { recursive: true });
      mkdirSync(join(root, "external"));
      writeFileSync(join(root, "external", "fullwidth.md"), `source: ～/${name}\n`, "utf8");
      writeFileSync(join(root, "external", "spaced.md"), `source: ~ /${name}\n`, "utf8");
      writeFileSync(join(root, "external", "zwsp.md"), `source: \u200B~/${name}\n`, "utf8");

      const result = getExternalMounts(root);
      assert.deepEqual(result.warnings, []);
      assert.equal(result.mounts.length, 3);
      for (const mount of result.mounts) assert.equal(mount.source, target);
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(target, { recursive: true, force: true });
    }
  });

  it("accepts a folder mount with a .machine_code tree", () => {
    const root = mkdtempSync(join(tmpdir(), "mc-external-folder-"));
    try {
      const source = join(root, "other-repo");
      mkdirSync(join(source, ".machine_code"), { recursive: true });
      mkdirSync(join(root, "external"));
      writeFileSync(join(root, "external", "folder.md"), descriptor(source), "utf8");

      const result = getExternalMounts(root);
      assert.equal(result.mounts.length, 1);
      assert.equal(result.mounts[0].isFolder, true);
      assert.equal(result.mounts[0].machineCodePresent, true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
