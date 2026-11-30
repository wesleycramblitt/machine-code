/**
 * Orchestrator circuit breaker.
 *
 * One run that finds no eligible model in either tier must stop the whole
 * orchestrator — otherwise the scheduler re-dispatches issue after issue into
 * the same dead end. An exhausted run that already caused a stop stays
 * acknowledged so a later Start does not immediately re-stop on old history.
 *
 * No network or provider calls. Run with: npm test
 */
import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { layout } from "../dist/paths.js";
import { RunRecorder } from "../dist/state/runs.js";
import { migrateRunSummary, writeJsonAtomic } from "../dist/state/run-schema.js";
import { orchestratorStateFile, readOrchestratorState } from "../dist/orchestration/store.js";
import { createOrchestratorLoop } from "../dist/orchestration/loop.js";

const ORIGINAL_HOME = process.env.MACHINE_CODE_HOME;
afterEach(() => {
  if (ORIGINAL_HOME === undefined) delete process.env.MACHINE_CODE_HOME;
  else process.env.MACHINE_CODE_HOME = ORIGINAL_HOME;
});

function fixture() {
  const home = mkdtempSync(join(tmpdir(), "mc-orch-home-"));
  const repoRoot = mkdtempSync(join(tmpdir(), "mc-orch-repo-"));
  process.env.MACHINE_CODE_HOME = home;
  mkdirSync(join(repoRoot, ".machine_code", "local", "runs"), { recursive: true });
  writeFileSync(join(home, "projects.jsonl"), repoRoot + "\n");
  return { home, repoRoot, repo: layout(repoRoot) };
}

function cleanup(fx) {
  rmSync(fx.home, { recursive: true, force: true });
  rmSync(fx.repoRoot, { recursive: true, force: true });
}

function writeState(repo, patch = {}) {
  writeJsonAtomic(orchestratorStateFile(repo), {
    settings: { processes: 1, tier: "paid", tier2: "free", engineerMinFit: 6, architectMinFit: 6 },
    active: true,
    startedRunIds: [],
    acknowledgedExhaustionRunIds: [],
    ...patch,
  });
}

function writeRun(fx, id, patch = {}) {
  const dir = join(fx.repo.runsDir, id);
  mkdirSync(dir, { recursive: true });
  const now = new Date().toISOString();
  writeFileSync(
    join(dir, "run.json"),
    JSON.stringify({
      schemaVersion: 2,
      id,
      repoRoot: fx.repoRoot,
      itemId: "task",
      agent: "engineer",
      mode: "direct",
      request: "do the task",
      status: "failed",
      pid: 999_999,
      startedAt: now,
      lastActivityAt: now,
      turns: 0,
      usage: {
        input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
        contextChars: 0, contextTokens: 0, peakContextChars: 0, peakContextTokens: 0,
      },
      cost: { actual: 0, estimated: 0 },
      modelCalls: 0,
      error: "all eligible models failed (2 tried)",
      exhaustedModels: true,
      ...patch,
    }),
  );
}

describe("orchestrator model-exhaustion stop", () => {
  it("stops scheduling on the first exhausted run and acknowledges its id", () => {
    const fx = fixture();
    try {
      writeState(fx.repo, { startedRunIds: ["exhaust-1"] });
      writeRun(fx, "exhaust-1");
      const launches = [];
      const stops = [];
      const loop = createOrchestratorLoop({
        home: fx.home,
        launch: (args, repoRoot) => {
          launches.push([args, repoRoot]);
          return true;
        },
        onModelExhaustion: (_repoRoot, run) => stops.push(run.id),
      });
      try {
        loop.watch(fx.repoRoot);
        const state = readOrchestratorState(fx.repo);
        assert.equal(state.active, false);
        assert.deepEqual(state.acknowledgedExhaustionRunIds, ["exhaust-1"]);
        assert.deepEqual(launches, []);
        assert.deepEqual(stops, ["exhaust-1"]);
      } finally {
        loop.dispose();
      }
    } finally {
      cleanup(fx);
    }
  });

  it("a restarted orchestrator ignores old exhaustion and dispatches new work", () => {
    const fx = fixture();
    try {
      writeState(fx.repo, {
        startedRunIds: ["exhaust-1"],
        acknowledgedExhaustionRunIds: ["exhaust-1"],
      });
      writeRun(fx, "exhaust-1");
      mkdirSync(join(fx.repo.repoDir, "issues", "features", "todo"), { recursive: true });
      writeFileSync(
        join(fx.repo.repoDir, "issues", "features", "todo", "task.md"),
        "# Task\n\nDo the task.\n",
      );
      const launches = [];
      const stops = [];
      const loop = createOrchestratorLoop({
        home: fx.home,
        launch: (args) => {
          launches.push(args);
          return true;
        },
        onModelExhaustion: (_repoRoot, run) => stops.push(run.id),
      });
      try {
        loop.watch(fx.repoRoot);
        assert.equal(readOrchestratorState(fx.repo).active, true);
        assert.deepEqual(stops, []);
        assert.equal(launches.length, 1);
        assert.ok(launches[0].includes("task"));
      } finally {
        loop.dispose();
      }
    } finally {
      cleanup(fx);
    }
  });

  it("the recorder persists exhaustion and clears it when the run is resumed", () => {
    const fx = fixture();
    try {
      const recorder = new RunRecorder(fx.repo, {
        agent: "engineer", mode: "direct", request: "x", repoRoot: fx.repoRoot,
      });
      recorder.event("retry_exhausted", { tried: ["a", "b"] });
      assert.equal(recorder.current.exhaustedModels, true);
      recorder.finalize("failed", "all eligible models failed");
      const stored = migrateRunSummary(JSON.parse(readFileSync(join(recorder.dir, "run.json"), "utf8")));
      assert.equal(stored.exhaustedModels, true);
      assert.equal(RunRecorder.reopen(fx.repo, stored).current.exhaustedModels, undefined);
    } finally {
      cleanup(fx);
    }
  });
});
