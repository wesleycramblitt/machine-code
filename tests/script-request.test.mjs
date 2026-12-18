/**
 * Script requests and run-scoped allow-once:
 * - an issue's `allow:` list pre-authorizes scripts for its runs only
 * - an agent can request one untrusted script; the human answer grants it
 *   for the run (or persists Trust), never automatically
 *
 * No network or provider calls. Run with: npm test
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { layout } from "../dist/paths.js";
import { allowScriptErrors, findIssue, updateIssueContents, writeIssue } from "../dist/plan/issues.js";
import { allCommands, runCommand } from "../dist/commands/registry.js";
import { appendInbox } from "../dist/state/question.js";
import { commandTool } from "../dist/tools/index.js";

function repo() {
  const root = mkdtempSync(join(tmpdir(), "mc-script-request-"));
  mkdirSync(join(root, ".machine_code"), { recursive: true });
  mkdirSync(join(root, "scripts"), { recursive: true });
  const script = join(root, "scripts", "gen.sh");
  writeFileSync(script, "#!/bin/sh\necho generated\n", "utf8");
  chmodSync(script, 0o755);
  return root;
}

function fakeRecorder() {
  const events = [];
  return {
    events,
    event(type, data) {
      events.push({ type, ...(data ?? {}) });
    },
    setStatus() {},
  };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitForEvent(recorder, type, timeoutMs = 2_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const found = recorder.events.find((event) => event.type === type);
    if (found) return found;
    await sleep(10);
  }
  throw new Error(`timed out waiting for ${type}; got ${recorder.events.map((e) => e.type).join(", ")}`);
}

describe("issue allow list", () => {
  it("round-trips allow: through write/read/update and rejects bad kinds or names", () => {
    const root = repo();
    try {
      const l = layout(root);
      writeIssue(l, {
        kind: "features",
        slug: "allow-roundtrip",
        prompt: "x".repeat(240),
        allow: ["gen", "sync"],
      });
      const issue = findIssue(l, "allow-roundtrip");
      assert.deepEqual(issue.allow, ["gen", "sync"]);
      assert.match(readFileSync(issue.path, "utf8"), /^allow: gen, sync$/m);

      const updated = updateIssueContents(l, "allow-roundtrip", { prompt: issue.body, allow: ["gen"] });
      assert.deepEqual(updated.allow, ["gen"]);
      const cleared = updateIssueContents(l, "allow-roundtrip", { prompt: issue.body, allow: [] });
      assert.deepEqual(cleared.allow, []);
      assert.doesNotMatch(readFileSync(cleared.path, "utf8"), /^allow:/m);

      assert.match(allowScriptErrors("ideas", ["gen"])[0], /never runs repo scripts/);
      assert.match(allowScriptErrors("features", ["bad name!"])[0], /not a script name/);
      assert.equal(allowScriptErrors("features", ["gen"]).length, 0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("core:script-request", () => {
  it("refuses unknown script names and names already allowed", async () => {
    const root = repo();
    try {
      const l = layout(root);
      const commands = allCommands(l, { scriptsRoot: root });
      const unknown = await runCommand("core:script-request", { name: "nope" }, { root, repoRoot: root, commands });
      assert.equal(unknown.isError, true);
      assert.match(unknown.text, /unknown script nope/);

      writeFileSync(
        join(root, ".machine_code", "allowed_scripts.toml"),
        '[[script]]\npath = "scripts/gen.sh"\n[[script]]\nname = "quick"\ncommand = "make -j4"\n',
        "utf8",
      );
      const trusted = await runCommand("core:script-request", { name: "gen" }, { root, repoRoot: root, commands });
      assert.equal(trusted.isError, false);
      assert.match(trusted.text, /already allowed/);
      // Inline entries are Trust by definition: there is nothing to request.
      const inline = await runCommand("core:script-request", { name: "quick" }, { root, repoRoot: root, commands });
      assert.equal(inline.isError, false);
      assert.match(inline.text, /already allowed/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("explains that a script created in the run tree cannot run this run", async () => {
    const root = repo();
    const worktree = mkdtempSync(join(tmpdir(), "mc-script-wt-"));
    try {
      mkdirSync(join(worktree, "scripts"), { recursive: true });
      writeFileSync(join(worktree, "scripts", "fresh.sh"), "#!/bin/sh\necho fresh\n", "utf8");
      const commands = allCommands(layout(root), { scriptsRoot: root });
      const result = await runCommand(
        "core:script-request",
        { name: "fresh" },
        { root: worktree, repoRoot: root, commands },
      );
      assert.equal(result.isError, true);
      assert.match(result.text, /exists only in this run tree/);
      assert.match(result.text, /runs next run/);
      // No question was asked: the request never reaches the human.
      assert.ok(!existsSync(join(worktree, "script-allow.jsonl")));
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(worktree, { recursive: true, force: true });
    }
  });

  it("grants one script for the run after the human allows it, and the run can then execute it", async () => {
    const root = repo();
    const runDir = mkdtempSync(join(tmpdir(), "mc-script-run-"));
    try {
      const l = layout(root);
      const commands = allCommands(l, { scriptsRoot: root });
      const recorder = fakeRecorder();
      const pending = runCommand(
        "core:script-request",
        { name: "gen", why: "assets must be regenerated" },
        { root, repoRoot: root, commands, runDir, recorder, canAsk: true, signal: new AbortController().signal },
      );
      const question = await waitForEvent(recorder, "question");
      assert.match(question.text, /Allow script gen/);
      assert.deepEqual(question.options, ["Allow once for this run", "Trust in allowed_scripts.toml", "Deny"]);
      appendInbox(runDir, { questionId: question.questionId, kind: "answer", text: "Allow once for this run", source: "test" });
      const result = await pending;
      assert.equal(result.isError, false, result.text);
      assert.match(result.text, /allowed for this run only/);
      assert.ok(existsSync(join(runDir, "script-allow.jsonl")));

      // The run now executes the script without any Trust config.
      const tool = commandTool({
        root,
        repoRoot: root,
        commands,
        runDir,
        allowMutations: true,
        capabilities: ["code:write"],
      });
      const out = await tool.execute("t1", { action: "run", name: "script:gen", args: {} }, new AbortController().signal);
      const text = out.content.map((part) => part.text ?? "").join("\n");
      assert.ok(!out.isError, text);
      assert.match(text, /generated/);
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(runDir, { recursive: true, force: true });
    }
  });

  it("persists Trust when the human chooses it", async () => {
    const root = repo();
    const runDir = mkdtempSync(join(tmpdir(), "mc-script-run-"));
    try {
      const l = layout(root);
      const commands = allCommands(l, { scriptsRoot: root });
      const recorder = fakeRecorder();
      const pending = runCommand(
        "core:script-request",
        { name: "gen" },
        { root, repoRoot: root, commands, runDir, recorder, canAsk: true, signal: new AbortController().signal },
      );
      const question = await waitForEvent(recorder, "question");
      appendInbox(runDir, { questionId: question.questionId, kind: "answer", text: "Trust in allowed_scripts.toml", source: "test" });
      const result = await pending;
      assert.equal(result.isError, false, result.text);
      const config = readFileSync(join(root, ".machine_code", "allowed_scripts.toml"), "utf8");
      assert.match(config, /\[\[script\]\]\npath = "scripts\/gen\.sh"/);
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(runDir, { recursive: true, force: true });
    }
  });

  it("denies by default and never grants on a denial or without a human channel", async () => {
    const root = repo();
    const runDir = mkdtempSync(join(tmpdir(), "mc-script-run-"));
    try {
      const l = layout(root);
      const commands = allCommands(l, { scriptsRoot: root });
      const recorder = fakeRecorder();
      const pending = runCommand(
        "core:script-request",
        { name: "gen" },
        { root, repoRoot: root, commands, runDir, recorder, canAsk: true, signal: new AbortController().signal },
      );
      const question = await waitForEvent(recorder, "question");
      appendInbox(runDir, { questionId: question.questionId, kind: "answer", text: "Deny", source: "test" });
      const denied = await pending;
      assert.equal(denied.isError, true);
      assert.match(denied.text, /denied/);
      assert.ok(!existsSync(join(runDir, "script-allow.jsonl")));

      const autonomous = await runCommand(
        "core:script-request",
        { name: "gen" },
        { root, repoRoot: root, commands, runDir, recorder, canAsk: false },
      );
      assert.equal(autonomous.isError, true);
      assert.match(autonomous.text, /no human channel/);
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(runDir, { recursive: true, force: true });
    }
  });
});
