/**
 * runData contract tests.
 *
 * One run directory is read through the typed actions only: summary, paged
 * events with type filters and field caps, paged transcript and state,
 * process records and one process's logs. The run directory itself is never
 * addressable by path, and the tool is read-only.
 *
 * No network or provider calls. Run with: npm test
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const HOME = mkdtempSync(join(tmpdir(), "mc-rundata-home-"));
process.env.MACHINE_CODE_HOME = HOME;

const { runDataTool } = await import("../dist/tools/run-data.js");

const RUN_ID = "20261218-000000-abcd";

function makeProject() {
  const project = mkdtempSync(join(tmpdir(), "mc-rundata-repo-"));
  const runDir = join(project, ".machine_code", "local", "runs", RUN_ID);
  mkdirSync(join(runDir, "processes"), { recursive: true });
  writeFileSync(join(HOME, "projects.jsonl"), `${project}\n`);
  writeFileSync(
    join(runDir, "run.json"),
    JSON.stringify({
      id: RUN_ID,
      agent: "engineer",
      status: "completed",
      request: "do the thing",
      startedAt: "2026-12-18T00:00:00.000Z",
      turns: 2,
      modelCalls: 2,
    }),
  );
  const events = [
    { t: "t1", type: "run_start", agent: "engineer" },
    { t: "t2", type: "model_request", call: 1, input: "x".repeat(3_000) },
    { t: "t3", type: "tool_call", tool: "inspect" },
    { t: "t4", type: "gate_retry", attempt: 1, failure: "boom" },
    { t: "t5", type: "model_call_end", call: 1, text: "done" },
  ];
  writeFileSync(join(runDir, "events.jsonl"), events.map((e) => JSON.stringify(e)).join("\n") + "\n");
  writeFileSync(
    join(runDir, "transcript.json"),
    JSON.stringify({
      savedAt: "2026-12-18T00:01:00.000Z",
      agent: "engineer",
      request: "do the thing",
      messages: [
        { role: "user", content: "hi" },
        { role: "assistant", content: "hello" },
        { role: "toolResult", content: "big" },
      ],
    }),
  );
  writeFileSync(
    join(runDir, "state.jsonl"),
    `${JSON.stringify({ turn: 1, phase: "build" })}\n${JSON.stringify({ turn: 2, phase: "verify" })}\n`,
  );
  writeFileSync(join(runDir, "processes.jsonl"), `${JSON.stringify({ id: "p-0001", name: "worktree:git" })}\n`);
  writeFileSync(join(runDir, "processes", "p-0001.stdout.log"), "build ok\n");
  writeFileSync(join(runDir, "context.json"), JSON.stringify({ chars: 10, sources: [{ kind: "issue" }] }));
  return project;
}

function ctxFor(project, capabilities = ["run:read"]) {
  return { root: project, repoRoot: project, commands: new Map(), capabilities };
}

describe("runData", () => {
  it("lists and reads a run by unique suffix", async () => {
    const project = makeProject();
    try {
      const tool = runDataTool(ctxFor(project));
      const list = await tool.execute("1", { action: "list" }, undefined);
      assert.match(list.content[0].text, new RegExp(RUN_ID));
      const read = await tool.execute("2", { action: "read", id: "abcd" }, undefined);
      assert.match(read.content[0].text, /status: completed/);
      assert.match(read.content[0].text, /modelCalls: 2/);
      assert.match(read.content[0].text, /events \(last 5 of 5; use action events/);
    } finally {
      rmSync(project, { recursive: true, force: true });
    }
  });

  it("pages events and filters by type", async () => {
    const project = makeProject();
    try {
      const tool = runDataTool(ctxFor(project));
      const first = await tool.execute("1", { action: "events", id: RUN_ID, limit: 2 }, undefined);
      assert.match(first.content[0].text, /events: 5 total, showing 0-1, next offset 2/);
      assert.match(first.content[0].text, /\[0\] .*run_start/);
      assert.match(first.content[0].text, /\[1\] .*model_request/);
      const second = await tool.execute("2", { action: "events", id: RUN_ID, offset: 2, limit: 2 }, undefined);
      assert.match(second.content[0].text, /showing 2-3, next offset 4/);
      const filtered = await tool.execute("3", { action: "events", id: RUN_ID, types: "gate_retry" }, undefined);
      assert.match(filtered.content[0].text, /matching gate_retry/);
      assert.match(filtered.content[0].text, /gate_retry/);
      assert.doesNotMatch(filtered.content[0].text, /run_start/);
    } finally {
      rmSync(project, { recursive: true, force: true });
    }
  });

  it("caps long fields by default and serves them whole with full", async () => {
    const project = makeProject();
    try {
      const tool = runDataTool(ctxFor(project));
      const capped = await tool.execute("1", { action: "events", id: RUN_ID, types: "model_request" }, undefined);
      assert.match(capped.content[0].text, /full:true/);
      assert.ok(!capped.content[0].text.includes("x".repeat(3_000)));
      const full = await tool.execute("2", { action: "events", id: RUN_ID, types: "model_request", full: true }, undefined);
      assert.ok(full.content[0].text.includes("x".repeat(3_000)));
    } finally {
      rmSync(project, { recursive: true, force: true });
    }
  });

  it("pages the transcript by message index", async () => {
    const project = makeProject();
    try {
      const tool = runDataTool(ctxFor(project));
      const out = await tool.execute("1", { action: "transcript", id: RUN_ID, offset: 1, limit: 1 }, undefined);
      assert.match(out.content[0].text, /messages: 3 total, showing 1-1, next offset 2/);
      assert.match(out.content[0].text, /\[1\] .*hello/);
      assert.doesNotMatch(out.content[0].text, /\[0\]/);
    } finally {
      rmSync(project, { recursive: true, force: true });
    }
  });

  it("reads state, process records, one process log, and context", async () => {
    const project = makeProject();
    try {
      const tool = runDataTool(ctxFor(project));
      const state = await tool.execute("1", { action: "state", id: RUN_ID }, undefined);
      assert.match(state.content[0].text, /state entries: 2 total/);
      const processes = await tool.execute("2", { action: "processes", id: RUN_ID }, undefined);
      assert.match(processes.content[0].text, /process records: 1 total/);
      assert.match(processes.content[0].text, /p-0001/);
      const log = await tool.execute("3", { action: "process", id: RUN_ID, process: "p-0001" }, undefined);
      assert.match(log.content[0].text, /build ok/);
      const bad = await tool.execute("4", { action: "process", id: RUN_ID, process: "../../etc/passwd" }, undefined);
      assert.match(bad.content[0].text, /invalid process id/);
      const context = await tool.execute("5", { action: "context", id: RUN_ID }, undefined);
      assert.match(context.content[0].text, /"kind": "issue"/);
    } finally {
      rmSync(project, { recursive: true, force: true });
    }
  });

  it("requires the run:read capability", async () => {
    const project = makeProject();
    try {
      const tool = runDataTool(ctxFor(project, []));
      const out = await tool.execute("1", { action: "list" }, undefined);
      assert.equal(out.isError, true);
      assert.match(out.content[0].text, /run:read/);
    } finally {
      rmSync(project, { recursive: true, force: true });
    }
  });
});
