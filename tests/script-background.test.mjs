/**
 * Background repo-script execution tests.
 *
 * Scripts have no wall-clock timeout (generation work runs for minutes):
 * foreground runs block until exit, and `background: true` starts a
 * script detached through the process supervisor, returning a process
 * id immediately. The model then polls/blocks/kills via the
 * process:list, process:logs, process:wait, and process:kill commands.
 * Non-script commands do not accept background execution.
 *
 * No network or provider calls. Run with: npm test
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { commandTool } from "../dist/tools/index.js";
import { CORE_COMMANDS } from "../dist/commands/registry.js";
import { scriptCommands } from "../dist/commands/scripts.js";
import { processCommands } from "../dist/commands/processes.js";
import { ProcessSupervisor } from "../dist/processes/supervisor.js";
import { runProc } from "../dist/proc.js";

function setup() {
  const repoRoot = mkdtempSync(join(tmpdir(), "mc-bg-repo-"));
  const runDir = mkdtempSync(join(tmpdir(), "mc-bg-run-"));
  mkdirSync(join(repoRoot, "scripts"), { recursive: true });
  const write = (name, body) => {
    const file = join(repoRoot, "scripts", name);
    writeFileSync(file, body, "utf8");
    chmodSync(file, 0o755);
  };
  write("fast.sh", "#!/bin/sh\necho \"fast:$1\"\n");
  write("slow.sh", "#!/bin/sh\necho \"slow-start:$1\"\nsleep \"${2:-3}\"\necho \"slow-done:$1\"\n");
  write("untrusted.sh", "#!/bin/sh\necho \"untrusted-ran\"\n");
  write("env.sh", "#!/bin/sh\necho \"mc-wt=$MC_WORKTREE\"\necho \"mc-root=$MC_ROOT\"\n");
  // Trust these scripts: unlisted scripts are blocked by default, and
  // "allow once" covers the rest for one run.
  mkdirSync(join(repoRoot, ".machine_code"), { recursive: true });
  writeFileSync(
    join(repoRoot, ".machine_code", "allowed_scripts.toml"),
    [
      "[[script]]", 'path = "scripts/fast.sh"',
      "[[script]]", 'path = "scripts/slow.sh"',
      'usage = "<job> [seconds]"',
      "[[script]]", 'path = "scripts/env.sh"',
      "",
    ].join("\n"),
    "utf8",
  );
  const commands = new Map([
    ...CORE_COMMANDS,
    ...scriptCommands(repoRoot),
    ...processCommands().map((spec) => [spec.name, spec]),
  ]);
  const supervisor = new ProcessSupervisor({ runId: "test-bg", runDir });
  const ctx = {
    root: repoRoot,
    repoRoot,
    commands,
    tools: ["command"],
    allowMutations: true,
    capabilities: ["code:read", "code:write", "context:inherit", "run:read"],
    processes: supervisor,
    runDir,
  };
  return { repoRoot, runDir, commands, supervisor, tool: commandTool(ctx) };
}

const text = (out) => out.content.map((c) => c.text ?? "").join("\n");
const signal = () => new AbortController().signal;

describe("background script execution", () => {
  it("gives script specs no timeout and background support", () => {
    const { commands } = setup();
    const spec = commands.get("script:slow");
    assert.equal(spec.timeoutMs, 0);
    assert.equal(spec.backgroundable, true);
    assert.ok(spec.schema.background);
    assert.ok(spec.schema.argv);
    // A declared usage is surfaced through describe, not hidden in the source.
    assert.match(spec.schema.argv.description, /Declared usage: <job> \[seconds\]/);
  });

  it("runs a script in the foreground until exit (no wall-clock kill)", async () => {
    const { repoRoot, runDir, tool } = setup();
    try {
      const out = await tool.execute(
        "t1",
        { action: "run", name: "script:fast", args: { argv: ["hello world"] } },
        signal(),
      );
      assert.ok(!out.isError, text(out));
      assert.match(text(out), /fast:hello world/);
    } finally {
      rmSync(repoRoot, { recursive: true, force: true });
      rmSync(runDir, { recursive: true, force: true });
    }
  });

  it("starts a script in the background and waits for it to finish", async () => {
    const { repoRoot, runDir, tool } = setup();
    try {
      const startedAt = Date.now();
      const start = await tool.execute(
        "t1",
        { action: "run", name: "script:slow", args: { argv: ["job1", "3"], background: true } },
        signal(),
      );
      const startMs = Date.now() - startedAt;
      assert.ok(!start.isError, text(start));
      assert.ok(startMs < 2500, `background start returned in ${startMs}ms (script sleeps 3s)`);
      const started = text(start);
      assert.match(started, /started script:slow as process (p-\d+)/);
      const id = started.match(/(p-\d+)/)[1];

      const listed = await tool.execute("t2", { action: "run", name: "process:list", args: {} }, signal());
      assert.ok(!listed.isError, text(listed));
      assert.match(text(listed), new RegExp(id));

      const waited = await tool.execute(
        "t3",
        { action: "run", name: "process:wait", args: { id, timeoutMs: 15000 } },
        signal(),
      );
      assert.ok(!waited.isError, text(waited));
      assert.match(text(waited), /finished status=exited/);
      assert.match(text(waited), /slow-start:job1/);
      assert.match(text(waited), /slow-done:job1/);

      const logs = await tool.execute(
        "t4",
        { action: "run", name: "process:logs", args: { id, lines: 10 } },
        signal(),
      );
      assert.ok(!logs.isError, text(logs));
      assert.match(text(logs), /slow-done:job1/);
    } finally {
      rmSync(repoRoot, { recursive: true, force: true });
      rmSync(runDir, { recursive: true, force: true });
    }
  });

  it("process:wait times out as a poll (process keeps running), process:kill stops it", async () => {
    const { repoRoot, runDir, tool } = setup();
    try {
      const start = await tool.execute(
        "t1",
        { action: "run", name: "script:slow", args: { argv: ["job2", "30"], background: true } },
        signal(),
      );
      const id = text(start).match(/(p-\d+)/)[1];

      const polled = await tool.execute(
        "t2",
        { action: "run", name: "process:wait", args: { id, timeoutMs: 300 } },
        signal(),
      );
      assert.match(text(polled), /still running/);

      const killed = await tool.execute(
        "t3",
        { action: "run", name: "process:kill", args: { id } },
        signal(),
      );
      assert.ok(!killed.isError, text(killed));

      const waited = await tool.execute(
        "t4",
        { action: "run", name: "process:wait", args: { id, timeoutMs: 10000 } },
        signal(),
      );
      assert.match(text(waited), /finished status=(killed|failed)/);
    } finally {
      rmSync(repoRoot, { recursive: true, force: true });
      rmSync(runDir, { recursive: true, force: true });
    }
  });

  it("blocks an untrusted script unless the run allows it once", async () => {
    const { repoRoot, runDir, commands } = setup();
    try {
      const base = {
        root: repoRoot,
        repoRoot,
        commands,
        tools: ["command"],
        allowMutations: true,
        capabilities: ["code:read", "code:write", "context:inherit", "run:read"],
      };
      const blocked = await commandTool(base).execute(
        "t1",
        { action: "run", name: "script:untrusted", args: {} },
        signal(),
      );
      assert.equal(blocked.isError, true);
      assert.match(text(blocked), /is blocked/);

      const allowed = await commandTool({ ...base, scriptAllow: ["untrusted"] }).execute(
        "t2",
        { action: "run", name: "script:untrusted", args: {} },
        signal(),
      );
      assert.ok(!allowed.isError, text(allowed));
      assert.match(text(allowed), /untrusted-ran/);
    } finally {
      rmSync(repoRoot, { recursive: true, force: true });
      rmSync(runDir, { recursive: true, force: true });
    }
  });

  it("exposes MC_WORKTREE and MC_ROOT to scripts", async () => {
    const { repoRoot, runDir, tool } = setup();
    try {
      const out = await tool.execute("t1", { action: "run", name: "script:env", args: {} }, signal());
      assert.ok(!out.isError, text(out));
      assert.match(text(out), new RegExp(`mc-wt=${repoRoot}`));
      assert.match(text(out), new RegExp(`mc-root=${repoRoot}`));
    } finally {
      rmSync(repoRoot, { recursive: true, force: true });
      rmSync(runDir, { recursive: true, force: true });
    }
  });

  it("refuses background on non-script commands and scripts for read-only roles", async () => {
    const { repoRoot, runDir, commands, tool } = setup();
    try {
      const core = await tool.execute(
        "t1",
        { action: "run", name: "core:status", args: { background: true } },
        signal(),
      );
      assert.equal(core.isError, true);

      const readonlyTool = commandTool({
        root: repoRoot,
        repoRoot,
        commands,
        tools: ["command"],
        allowMutations: false,
        capabilities: ["code:read", "context:inherit", "run:read"],
      });
      const denied = await readonlyTool.execute(
        "t2",
        { action: "run", name: "script:slow", args: { argv: ["x"], background: true } },
        signal(),
      );
      assert.equal(denied.isError, true);
      assert.match(text(denied), /requires code:write/);
    } finally {
      rmSync(repoRoot, { recursive: true, force: true });
      rmSync(runDir, { recursive: true, force: true });
    }
  });

  it("runProc with timeout 0 does not kill a slow process", async () => {
    const result = await runProc("sh", ["-c", "sleep 1; echo awake"], {
      cwd: tmpdir(),
      timeoutMs: 0,
    });
    assert.equal(result.outcome, "exit");
    assert.equal(result.code, 0);
    assert.match(result.stdout, /awake/);
  });
});
