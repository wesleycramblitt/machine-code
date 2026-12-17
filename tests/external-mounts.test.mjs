/**
 * Mounts are declared in TOML:
 *   <repo>/.machine_code/mounts.toml   tracked, repo defaults
 *   ~/.machine_code/mounts.toml  machine-local overrides and extras
 * Legacy `external/*.md` descriptors stay readable during migration.
 *
 * No network or provider calls. Run with: npm test
 */
import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { getExternalMounts } from "../dist/external/env.js";

// Keep machine config away from the real ~/.machine_code for every test.
const fakeHome = mkdtempSync(join(tmpdir(), "mc-machine-home-"));
process.env.MACHINE_CODE_HOME = fakeHome;

after(() => {
  delete process.env.MACHINE_CODE_HOME;
  rmSync(fakeHome, { recursive: true, force: true });
});

function repo(prefix = "mc-mounts-") {
  return mkdtempSync(join(tmpdir(), prefix));
}

function config(root, body) {
  mkdirSync(join(root, ".machine_code"), { recursive: true });
  writeFileSync(join(root, ".machine_code", "mounts.toml"), body, "utf8");
}

function machineConfig(body) {
  writeFileSync(join(fakeHome, "mounts.toml"), body, "utf8");
}

function clearMachine() {
  rmSync(join(fakeHome, "mounts.toml"), { force: true });
  rmSync(join(fakeHome, ".env"), { force: true });
}

function mount(name, source, description) {
  return `[[mount]]\nname = "${name}"\nsource = "${source}"${
    description ? `\ndescription = "${description}"` : ""
  }\n`;
}

describe("getExternalMounts (mounts.toml)", () => {
  it("reads a folder mount from the repo-root config", () => {
    const root = repo();
    try {
      const dir = join(root, "geometry");
      mkdirSync(dir);
      config(root, mount("geometry", dir, "geometry kernel"));

      const result = getExternalMounts(root);
      assert.deepEqual(result.warnings, []);
      assert.equal(result.mounts.length, 1);
      assert.equal(result.mounts[0].name, "geometry");
      assert.equal(result.mounts[0].source, dir);
      assert.equal(result.mounts[0].description, "geometry kernel");
      assert.equal(result.mounts[0].isFolder, true);
      assert.equal(result.mounts[0].machineCodePresent, false);
      assert.equal(result.mounts[0].origin, "repo");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("reads a file mount", () => {
    const root = repo();
    try {
      const file = join(root, "notes.md");
      writeFileSync(file, "body\n");
      config(root, mount("notes", file));

      const result = getExternalMounts(root);
      assert.deepEqual(result.warnings, []);
      assert.equal(result.mounts[0].source, file);
      assert.equal(result.mounts[0].isFolder, undefined);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("resolves a relative source against the repo root", () => {
    const base = mkdtempSync(join(tmpdir(), "mc-mounts-relative-"));
    try {
      const root = join(base, "workbench");
      const sibling = join(base, "geometry");
      mkdirSync(root);
      mkdirSync(sibling);
      config(root, mount("geometry", "../geometry"));

      const result = getExternalMounts(root);
      assert.deepEqual(result.warnings, []);
      assert.equal(result.mounts[0].source, sibling);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  it("expands a tilde and a repo .env variable", () => {
    const root = repo();
    const stamp = Date.now();
    const home = process.env.HOME;
    assert.ok(home);
    const tildeTarget = join(home, `mc-tilde-${stamp}`);
    const envTarget = join(root, "from-env");
    const varName = `MC_REPO_MOUNT_${stamp}`;
    try {
      mkdirSync(tildeTarget);
      mkdirSync(envTarget);
      writeFileSync(join(root, ".env"), `${varName}=${envTarget}\n`);
      config(
        root,
        mount("tilde", `~/${`mc-tilde-${stamp}`}`) + mount("env", `$${varName}`),
      );

      const result = getExternalMounts(root);
      assert.deepEqual(result.warnings, []);
      assert.equal(result.mounts.length, 2);
      const byName = new Map(result.mounts.map((m) => [m.name, m.source]));
      assert.equal(byName.get("tilde"), tildeTarget);
      assert.equal(byName.get("env"), envTarget);
    } finally {
      delete process.env[varName];
      rmSync(root, { recursive: true, force: true });
      rmSync(tildeTarget, { recursive: true, force: true });
    }
  });

  it("unions repo and machine mounts, with machine overriding by name", () => {
    const root = repo();
    const machineOnly = join(root, "machine-only");
    const repoWins = join(root, "repo-version");
    const machineWins = join(root, "machine-version");
    try {
      for (const dir of [machineOnly, repoWins, machineWins]) mkdirSync(dir);
      config(root, mount("shared", repoWins) + mount("repo-only", repoWins));
      machineConfig(mount("shared", machineWins) + mount("machine-only", machineOnly));

      const result = getExternalMounts(root);
      assert.deepEqual(result.warnings, []);
      assert.equal(result.mounts.length, 3);
      const byName = new Map(result.mounts.map((m) => [m.name, m]));
      assert.equal(byName.get("shared")?.source, machineWins);
      assert.equal(byName.get("shared")?.origin, "machine");
      assert.equal(byName.get("repo-only")?.origin, "repo");
      assert.equal(byName.get("machine-only")?.origin, "machine");
    } finally {
      clearMachine();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("keeps a repo .env value out of machine config", () => {
    const root = repo();
    const stamp = Date.now();
    const varName = `MC_SCOPE_${stamp}`;
    const repoDir = join(root, "repo-dir");
    const machineDir = join(root, "machine-dir");
    try {
      mkdirSync(repoDir);
      mkdirSync(machineDir);
      writeFileSync(join(root, ".env"), `${varName}=${repoDir}\n`);
      writeFileSync(join(fakeHome, ".env"), `${varName}=${machineDir}\n`);
      machineConfig(mount("scoped", `$${varName}`));

      const result = getExternalMounts(root);
      assert.deepEqual(result.warnings, []);
      assert.equal(result.mounts[0].source, machineDir);
    } finally {
      delete process.env[varName];
      clearMachine();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("lets a shell export win over both .env files", () => {
    const root = repo();
    const stamp = Date.now();
    const varName = `MC_SHELL_${stamp}`;
    const shellDir = join(root, "shell-dir");
    const repoDir = join(root, "repo-dir");
    try {
      mkdirSync(shellDir);
      mkdirSync(repoDir);
      process.env[varName] = shellDir;
      writeFileSync(join(root, ".env"), `${varName}=${repoDir}\n`);
      config(root, mount("shell", `$${varName}`));

      const result = getExternalMounts(root);
      assert.deepEqual(result.warnings, []);
      assert.equal(result.mounts[0].source, shellDir);
    } finally {
      delete process.env[varName];
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("rejects a relative source in machine config", () => {
    const root = repo();
    try {
      machineConfig(mount("loose", "../geometry"));
      const result = getExternalMounts(root);
      assert.equal(result.mounts.length, 0);
      assert.ok(result.warnings.some((warning) => /source must be absolute/.test(warning)));
    } finally {
      clearMachine();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("still reads legacy external/ descriptors and marks them deprecated", () => {
    const root = repo();
    try {
      const dir = join(root, "legacy-target");
      mkdirSync(dir);
      mkdirSync(join(root, "external"));
      writeFileSync(join(root, "external", "old.md"), `source: ${dir}\ndescription: old\n`);

      const result = getExternalMounts(root);
      assert.equal(result.mounts.length, 1);
      assert.equal(result.mounts[0].origin, "legacy");
      assert.equal(result.mounts[0].source, dir);
      assert.ok(result.warnings.some((warning) => /external\/: deprecated/.test(warning)));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("ignores legacy descriptors once mounts.toml exists", () => {
    const root = repo();
    try {
      const oldDir = join(root, "old-target");
      const newDir = join(root, "new-target");
      mkdirSync(oldDir);
      mkdirSync(newDir);
      mkdirSync(join(root, "external"));
      writeFileSync(join(root, "external", "same.md"), `source: ${oldDir}\n`);
      config(root, mount("same", newDir));

      const result = getExternalMounts(root);
      assert.equal(result.mounts.length, 1);
      assert.equal(result.mounts[0].source, newDir);
      assert.equal(result.mounts[0].origin, "repo");
      assert.ok(!result.warnings.some((warning) => /deprecated/.test(warning)));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("warns on invalid TOML instead of throwing", () => {
    const root = repo();
    try {
      config(root, "[[mount]\nname = \"broken\"\n");
      const result = getExternalMounts(root);
      assert.equal(result.mounts.length, 0);
      assert.ok(result.warnings.some((warning) => /invalid TOML/.test(warning)));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("warns on duplicate names within one file and keeps the first", () => {
    const root = repo();
    try {
      const first = join(root, "first");
      const second = join(root, "second");
      mkdirSync(first);
      mkdirSync(second);
      config(root, mount("dup", first) + mount("dup", second));

      const result = getExternalMounts(root);
      assert.equal(result.mounts.length, 1);
      assert.equal(result.mounts[0].source, first);
      assert.ok(result.warnings.some((warning) => /duplicate mount dup/.test(warning)));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("warns on missing source, bad name, and nonexistent path", () => {
    const root = repo();
    try {
      config(
        root,
        [
          '[[mount]]',
          'name = "no-source"',
          '[[mount]]',
          'name = "bad name"',
          'source = "/tmp"',
          '[[mount]]',
          'name = "gone"',
          `source = "${join(root, "does-not-exist")}"`,
          "",
        ].join("\n"),
      );

      const result = getExternalMounts(root);
      assert.equal(result.mounts.length, 0);
      assert.ok(result.warnings.some((warning) => /no-source: missing source/.test(warning)));
      assert.ok(result.warnings.some((warning) => /bad mount name/.test(warning)));
      assert.ok(result.warnings.some((warning) => /gone: source not found/.test(warning)));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
