/**
 * Issue changes commit into the nested repo. Every write path (create,
 * update, status move, delete) stages only its own file — a user's
 * uncommitted config edit is never swept into an agent's commit.
 *
 * Uses a local bare origin so no network is involved. Run with: npm test
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { layout } from "../dist/paths.js";
import { moveIssue, updateIssueContents, writeIssue } from "../dist/plan/issues.js";
import { metaRepoPull } from "../dist/meta-repo.js";

function git(cwd, args) {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

/** Repo with a nested repo whose origin is a local bare clone. */
function setup() {
  const root = mkdtempSync(join(tmpdir(), "mc-issue-commit-"));
  const bare = join(root, "origin.git");
  git(root, ["init", "-q", "--bare", bare]);
  git(root, ["init", "-q", "-b", "main"]);
  const dir = join(root, ".machine_code");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, ".gitignore"), "local/\n", "utf8");
  writeFileSync(join(dir, "gates.toml"), "[gates]\n", "utf8");
  git(dir, ["init", "-q", "-b", "main"]);
  git(dir, ["remote", "add", "origin", bare]);
  git(dir, ["add", "-A"]);
  git(dir, ["-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "-m", "init"]);
  git(dir, ["push", "-q", "-u", "origin", "main"]);
  return { root, bare, dir };
}

const wait = () => new Promise((resolve) => setTimeout(resolve, 400));

describe("issue changes commit to the nested repo", () => {
  it("commits a created issue and pushes it", async () => {
    const { root, bare, dir } = setup();
    try {
      const l = layout(root);
      writeIssue(l, { kind: "features", slug: "first", prompt: "x".repeat(240), files: ["src/a.ts"] });
      await wait();
      const log = git(bare, ["log", "--oneline", "main"]);
      assert.match(log, /Create feature first/);
      assert.match(git(bare, ["show", "--name-only", "--pretty=format:", "main"]), /issues\/features\/todo\/first\.md/);
      // A local config edit stays uncommitted: commits are surgical.
      writeFileSync(join(dir, "gates.toml"), '[gates]\nbuild = "true"\n', "utf8");
      const l2 = layout(root);
      updateIssueContents(l2, "first", { prompt: "y".repeat(240) });
      await wait();
      const dirty = git(dir, ["status", "--porcelain"])
        .split("\n")
        .filter(Boolean);
      assert.ok(dirty.some((line) => line.includes("gates.toml")), dirty.join("\n"));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("commits a status move as one change", async () => {
    const { root, bare } = setup();
    try {
      const l = layout(root);
      writeIssue(l, { kind: "features", slug: "moving", prompt: "x".repeat(240), files: ["src/a.ts"] });
      await wait();
      moveIssue(l, "moving", "needs-human-review");
      await wait();
      const log = git(bare, ["log", "--oneline", "main"]);
      assert.match(log, /Move moving → needs-human-review/);
      const files = git(bare, ["show", "--name-only", "--pretty=format:", "main"]).split("\n");
      assert.ok(files.includes("issues/features/needs-human-review/moving.md"), files.join("\n"));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("pull is a no-op when the nested repo has no remote changes", async () => {
    const { root } = setup();
    try {
      assert.equal(await metaRepoPull(layout(root)), true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
