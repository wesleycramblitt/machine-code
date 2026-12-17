/**
 * Nested per-project repo: name derivation, status tokens, and surgical
 * commits. All git operations here are local (a bare repo as origin) — no
 * network, no gh calls. Run with: npm test
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  metaRepoToken,
  parentRepoName,
  siblingRepoName,
  surgicalCommit,
} from "../dist/meta-repo.js";
import { layout as makeLayout } from "../dist/paths.js";

function git(cwd, args) {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

describe("nested repo helpers", () => {
  it("derives the sibling name from the parent origin URL", () => {
    const root = mkdtempSync(join(tmpdir(), "mc-meta-name-"));
    try {
      git(root, ["init", "-q"]);
      git(root, ["remote", "add", "origin", "https://dev.azure.com/Alphatrac/CAPARS/_git/CAPARSDev"]);
      const name = parentRepoName(root);
      assert.equal(name, "CAPARSDev");
      assert.equal(siblingRepoName(name), "CAPARSDev_machine_code");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("maps tracking states to compact footer tokens", () => {
    assert.equal(metaRepoToken("synced"), "CFG✓");
    assert.equal(metaRepoToken("local"), "CFG!");
    assert.equal(metaRepoToken("unavailable"), "CFG—");
  });

  it("stages only named paths and pushes to a local origin", async () => {
    const root = mkdtempSync(join(tmpdir(), "mc-meta-commit-"));
    try {
      const bare = join(root, "origin.git");
      const work = join(root, "work");
      mkdirSync(work);
      git(root, ["init", "-q", "--bare", bare]);
      git(work, ["init", "-q", "-b", "main"]);
      git(work, ["remote", "add", "origin", bare]);
      writeFileSync(join(work, "gates.toml"), "[gates]\n", "utf8");
      writeFileSync(join(work, "notes.txt"), "user edit, must stay untracked\n", "utf8");

      const l = makeLayout(work);
      // layout()'s repoDir is <work>/.machine_code; point it at the work tree
      // itself so the helper stages the two files we wrote there.
      const nested = { ...l, repoDir: work };
      const ok = await surgicalCommit(nested, ["gates.toml"], "add gates");
      assert.equal(ok, true);

      const tracked = git(work, ["ls-tree", "-r", "--name-only", "HEAD"]).split("\n").filter(Boolean);
      assert.deepEqual(tracked, ["gates.toml"]);
      assert.equal(git(work, ["status", "--porcelain"]).includes("notes.txt"), true);
      assert.ok(git(bare, ["log", "--oneline", "-1", "main"]).includes("add gates"));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
