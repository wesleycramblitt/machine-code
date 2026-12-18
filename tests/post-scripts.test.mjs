/**
 * Post-merge script tests.
 *
 * An issue's `post:` list declares repo scripts the runner executes on
 * the main checkout after the branch merges — work that must always
 * run once an issue lands, sequential and stop-on-first-failure. Ideas
 * and references never run post scripts; non-script entries fail.
 *
 * No network or provider calls. Run with: npm test
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { layout } from "../dist/paths.js";
import { findIssue, postScriptErrors, updateIssueContents, writeIssue } from "../dist/plan/issues.js";
import { resolvePostScripts } from "../dist/verify.js";
import { runIssuePostScripts } from "../dist/tasks/issue.js";

function repo() {
  const root = mkdtempSync(join(tmpdir(), "mc-post-test-"));
  const git = (...args) =>
    execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  git("init", "-q", "-b", "main");
  git("config", "user.email", "test@example.com");
  git("config", "user.name", "test");
  mkdirSync(join(root, "scripts"), { recursive: true });
  const script = (name, body) => {
    const file = join(root, "scripts", name);
    writeFileSync(file, body, "utf8");
    chmodSync(file, 0o755);
  };
  script("gen.sh", "#!/bin/sh\nset -eu\nprintf 'gen:%s\\n' \"$1\" > generated.txt\n");
  script("sync.sh", "#!/bin/sh\nset -eu\ntest -f generated.txt\nprintf 'synced\\n' > synced.txt\n");
  script("broken.sh", "#!/bin/sh\necho broken-output\nexit 7\n");
  // Scripts are blocked unless granted Trust in allowed_scripts.toml.
  mkdirSync(join(root, ".machine_code"), { recursive: true });
  writeFileSync(
    join(root, ".machine_code", "allowed_scripts.toml"),
    [
      "[[script]]",
      'path = "scripts/gen.sh"',
      "[[script]]",
      'path = "scripts/sync.sh"',
      "[[script]]",
      'path = "scripts/broken.sh"',
      "",
    ].join("\n"),
    "utf8",
  );
  writeFileSync(join(root, "a.txt"), "base\n");
  git("add", "-A");
  git("commit", "-q", "-m", "base");
  return root;
}

describe("post-merge scripts", () => {
  it("round-trips post: through write/read and update", () => {
    const root = repo();
    try {
      const l = layout(root);
      writeIssue(l, {
        kind: "features",
        slug: "post-roundtrip",
        prompt: "x".repeat(240),
        post: ["gen hello", "sync"],
      });
      const issue = findIssue(l, "post-roundtrip");
      assert.deepEqual(issue.post, ["gen hello", "sync"]);
      assert.match(readFileSync(issue.path, "utf8"), /^post: gen hello, sync$/m);

      const updated = updateIssueContents(l, "post-roundtrip", {
        prompt: issue.body,
        post: ["gen world"],
      });
      assert.deepEqual(updated.post, ["gen world"]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("rejects post scripts on ideas and non-script entries", () => {
    assert.equal(postScriptErrors("features", ["gen a --voice claire"]).length, 0);
    assert.match(postScriptErrors("ideas", ["gen"])[0], /never merges/);
    assert.match(postScriptErrors("features", ["make:build"])[0], /not a post script/);
    assert.throws(
      () => resolvePostScripts({ id: "x", kind: "features", goal: "g", context: [], constraints: [], acceptance: [], post: [{ command: "make:build" }] }),
      /entries must be <name>/,
    );
  });

  it("runs declared scripts in order on the main checkout after merge", async () => {
    const root = repo();
    try {
      const l = layout(root);
      writeIssue(l, {
        kind: "features",
        slug: "post-runs",
        prompt: "x".repeat(240),
        post: ["gen hello", "sync"],
      });
      const issue = findIssue(l, "post-runs");
      const outcome = await runIssuePostScripts(l, issue);
      assert.equal(outcome.ran, true);
      assert.equal(outcome.passed, true, outcome.results.map((r) => r.output).join("\n"));
      assert.equal(outcome.results.length, 2);
      // sync only succeeds because gen ran first, in the main checkout.
      assert.equal(readFileSync(join(root, "generated.txt"), "utf8"), "gen:hello\n");
      assert.equal(readFileSync(join(root, "synced.txt"), "utf8"), "synced\n");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("stops at the first failing script and reports it", async () => {
    const root = repo();
    try {
      const l = layout(root);
      writeIssue(l, {
        kind: "features",
        slug: "post-fails",
        prompt: "x".repeat(240),
        post: ["gen hello", "broken", "sync"],
      });
      const outcome = await runIssuePostScripts(l, findIssue(l, "post-fails"));
      assert.equal(outcome.ran, true);
      assert.equal(outcome.passed, false);
      assert.equal(outcome.results.length, 2, "sync must not run after broken");
      assert.match(outcome.results[1].output, /broken-output/);
      assert.ok(!existsSync(join(root, "synced.txt")));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("refuses an untrusted post script instead of running it", async () => {
    const root = repo();
    try {
      const l = layout(root);
      writeIssue(l, {
        kind: "features",
        slug: "post-untrusted",
        prompt: "x".repeat(240),
        post: ["sync"],
      });
      // Remove Trust for sync.sh after curation: the post script must not execute.
      writeFileSync(
        join(root, ".machine_code", "allowed_scripts.toml"),
        '[[script]]\npath = "scripts/gen.sh"\n',
        "utf8",
      );
      const outcome = await runIssuePostScripts(l, findIssue(l, "post-untrusted"));
      assert.equal(outcome.ran, true);
      assert.equal(outcome.passed, false);
      assert.match(outcome.results[0].output, /blocked/);
      assert.ok(!existsSync(join(root, "synced.txt")));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("refuses to curate a post script that allowed_scripts.toml does not list", () => {
    const root = repo();
    try {
      const l = layout(root);
      assert.throws(
        () =>
          writeIssue(l, {
            kind: "features",
            slug: "post-untrusted-write",
            prompt: "x".repeat(240),
            post: ["nope"],
          }),
        /"nope" is not a trusted script/,
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("never runs post scripts for ideas", async () => {
    const root = repo();
    try {
      const l = layout(root);
      writeIssue(l, { kind: "features", slug: "post-idea", prompt: "x".repeat(240) });
      const issue = { ...findIssue(l, "post-idea"), kind: "ideas", post: ["gen hello"] };
      const outcome = await runIssuePostScripts(l, issue);
      assert.equal(outcome.ran, false);
      assert.equal(outcome.passed, true);
      assert.ok(!existsSync(join(root, "generated.txt")));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
