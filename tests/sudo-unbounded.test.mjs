/**
 * The sudo role is the unbounded agent: its `sudo:exec` capability must grant
 * real access, not just the exec:run command. This pins the two refusals seen
 * in run 20261220-084927-i4pp — absolute paths outside the run root and
 * gate:* commands — so they only refuse roles without sudo:exec.
 *
 * No network or provider calls. Run with: npm test
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { resolveToolPath } from "../dist/tools/safety.js";
import { globTool, commandTool } from "../dist/tools/index.js";
import { inspectTool } from "../dist/tools/inspect.js";
import { CORE_COMMANDS } from "../dist/commands/registry.js";

const signal = new AbortController().signal;
const SUDO = ["code:read", "code:write", "context:inherit", "run:read", "sudo:exec"];
const ENGINEER = ["code:read", "code:write", "context:inherit", "run:read"];

function fixture() {
  const base = mkdtempSync(join(tmpdir(), "mc-sudo-"));
  const runRoot = join(base, "run");
  const outside = join(base, "outside");
  mkdirSync(runRoot, { recursive: true });
  mkdirSync(join(outside, "models"), { recursive: true });
  writeFileSync(join(outside, "models", "model.json"), '{"id":"local-7b"}\n', "utf8");
  writeFileSync(join(runRoot, "README.md"), "run root\n", "utf8");
  return { base, runRoot, outside };
}

function ctx(root, capabilities) {
  return { root, repoRoot: root, commands: CORE_COMMANDS, tools: ["glob", "inspect", "command"], capabilities };
}

async function run(tool, params) {
  const out = await tool.execute("t1", params, signal);
  return { out, text: out.content.map((part) => part.text ?? "").join("\n") };
}

describe("sudo unbounded access", () => {
  it("resolves absolute paths outside the root only with sudo:exec", () => {
    const root = mkdtempSync(join(tmpdir(), "mc-sudo-path-"));
    try {
      assert.equal(resolveToolPath(root, "/opt/models", SUDO), "/opt/models");
      assert.equal(resolveToolPath(root, "src/a", SUDO), join(root, "src/a"));
      assert.equal(resolveToolPath(root, "src/a", ENGINEER), join(root, "src/a"));
      assert.throws(() => resolveToolPath(root, "/opt/models", ENGINEER), /path escapes the worktree/);
      assert.throws(() => resolveToolPath(root, "/opt/models", undefined), /path escapes the worktree/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("glob searches an absolute folder outside the worktree for sudo", async () => {
    const f = fixture();
    try {
      const sudo = await run(globTool(ctx(f.runRoot, SUDO)), {
        pattern: "**/*.json",
        path: f.outside,
      });
      assert.ok(!sudo.out.isError, sudo.text);
      assert.match(sudo.text, /model\.json/);

      const engineer = await run(globTool(ctx(f.runRoot, ENGINEER)), {
        pattern: "**/*.json",
        path: f.outside,
      });
      assert.equal(engineer.out.isError, true);
      assert.match(engineer.text, /path escapes the worktree/);
    } finally {
      rmSync(f.base, { recursive: true, force: true });
    }
  });

  it("inspect reads an absolute file outside the worktree for sudo", async () => {
    const f = fixture();
    try {
      const path = join(f.outside, "models", "model.json");
      const sudo = await run(inspectTool(ctx(f.runRoot, SUDO)), { query: path, detail: "full" });
      assert.ok(!sudo.out.isError, sudo.text);
      assert.match(sudo.text, /local-7b/);

      const engineer = await run(inspectTool(ctx(f.runRoot, ENGINEER)), { query: path, detail: "full" });
      assert.equal(engineer.out.isError, true);
      assert.match(engineer.text, /path escapes the worktree/);
    } finally {
      rmSync(f.base, { recursive: true, force: true });
    }
  });

  it("lets sudo run a gate, but still refuses it for engineer", async () => {
    const f = fixture();
    try {
      const sudo = await run(commandTool(ctx(f.runRoot, SUDO)), {
        action: "run",
        name: "gate:build",
        args: {},
      });
      assert.ok(!sudo.text.includes("cannot run gates"), sudo.text);

      const engineer = await run(commandTool(ctx(f.runRoot, ENGINEER)), {
        action: "run",
        name: "gate:build",
        args: {},
      });
      assert.equal(engineer.out.isError, true);
      assert.match(engineer.text, /cannot run gates/);
    } finally {
      rmSync(f.base, { recursive: true, force: true });
    }
  });
});
