/**
 * Worktree `.env` copy tests.
 *
 * `.env` is machine-local and gitignored, so a fresh run worktree never
 * has one — but repo scripts and Makefile targets that source
 * `$ROOT/.env` (sync targets, voice generation, …) fail or resolve wrong
 * paths without it. Creating (or refreshing) a worktree copies the main
 * checkout's `.env` in as a snapshot; an agent edit there must never
 * rewrite the main checkout's file.
 *
 * No network or provider calls. Run with: npm test
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { layout } from "../dist/paths.js";
import { createWorktree, refreshReusedWorktree } from "../dist/worktree.js";

function repo() {
  const root = mkdtempSync(join(tmpdir(), "mc-worktree-env-"));
  const git = (...args) =>
    execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  git("init", "-q", "-b", "main");
  git("config", "user.email", "test@example.com");
  git("config", "user.name", "test");
  writeFileSync(join(root, "a.txt"), "base\n");
  writeFileSync(join(root, ".gitignore"), ".env\n.machine_code/\n");
  git("add", "a.txt", ".gitignore");
  git("commit", "-q", "-m", "base");
  writeFileSync(join(root, ".env"), "MARKER=from-main\n");
  return root;
}

describe("worktree .env copy", () => {
  it("copies the main checkout .env into a created worktree", async () => {
    const root = repo();
    try {
      assert.ok(!existsSync(join(root, ".machine_code", "local", "worktrees", "env-test-1")));
      const spec = await createWorktree({ layout: layout(root), runId: "env-test-1", kind: "run" });
      const envPath = join(spec.path, ".env");
      assert.ok(existsSync(envPath), "worktree .env exists");
      assert.equal(readFileSync(envPath, "utf8"), "MARKER=from-main\n");

      // It is a copy: editing the worktree file leaves the main one alone.
      writeFileSync(envPath, "MARKER=edited-in-worktree\n");
      assert.equal(readFileSync(join(root, ".env"), "utf8"), "MARKER=from-main\n");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("restores a missing .env when a worktree is refreshed for reuse", async () => {
    const root = repo();
    try {
      const spec = await createWorktree({ layout: layout(root), runId: "env-test-2", kind: "run" });
      unlinkSync(join(spec.path, ".env"));
      await refreshReusedWorktree(spec.path);
      assert.equal(readFileSync(join(spec.path, ".env"), "utf8"), "MARKER=from-main\n");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
