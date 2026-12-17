/**
 * Gates automatically receive the repo's .env values, without inheriting
 * unrelated process environment secrets.
 *
 * No network or provider calls. Run with: npm test
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { allCommands } from "../dist/commands/registry.js";
import { layout } from "../dist/paths.js";
import { runGates } from "../dist/verify.js";

function repo(body) {
  const root = mkdtempSync(join(tmpdir(), "mc-gate-env-"));
  mkdirSync(join(root, ".machine_code"), { recursive: true });
  writeFileSync(join(root, ".machine_code", "gates.toml"), body, "utf8");
  return root;
}

async function runGate(root, repoRoot, command) {
  const commands = allCommands(layout(repoRoot));
  return runGates([{ command, args: {}, required: true }], { root, repoRoot, commands });
}

describe("gate environment", () => {
  it("passes repo .env values to the gate shell", async () => {
    const root = repo('[gates]\nshow = "printf \'%s|%s\' \\"$GATE_TOKEN\\" \\"$GATE_OTHER\\""\n');
    const saved = [process.env.GATE_TOKEN, process.env.GATE_OTHER];
    try {
      delete process.env.GATE_TOKEN;
      delete process.env.GATE_OTHER;
      writeFileSync(join(root, ".env"), 'GATE_TOKEN="from repo"\nGATE_OTHER=plain\n', "utf8");
      const result = await runGate(root, root, "gate:show");
      assert.equal(result.passed, true, result.results[0].output);
      assert.equal(result.results[0].output, "from repo|plain");
    } finally {
      for (const [index, name] of ["GATE_TOKEN", "GATE_OTHER"].entries()) {
        if (saved[index] === undefined) delete process.env[name];
        else process.env[name] = saved[index];
      }
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("prefers the worktree .env and falls back to the main checkout .env", async () => {
    const main = repo('[gates]\nshow = "printf \'%s\' \\"$GATE_SCOPE\\""\n');
    const worktree = mkdtempSync(join(tmpdir(), "mc-gate-env-wt-"));
    const saved = process.env.GATE_SCOPE;
    try {
      delete process.env.GATE_SCOPE;
      writeFileSync(join(main, ".env"), "GATE_SCOPE=main\n", "utf8");

      // Worktree copy wins when present.
      writeFileSync(join(worktree, ".env"), "GATE_SCOPE=worktree\n", "utf8");
      const fromWorktree = await runGate(worktree, main, "gate:show");
      assert.equal(fromWorktree.passed, true, fromWorktree.results[0].output);
      assert.equal(fromWorktree.results[0].output, "worktree");

      // No worktree copy: fall back to the main checkout's .env.
      rmSync(join(worktree, ".env"));
      const fromMain = await runGate(worktree, main, "gate:show");
      assert.equal(fromMain.passed, true, fromMain.results[0].output);
      assert.equal(fromMain.results[0].output, "main");
    } finally {
      if (saved === undefined) delete process.env.GATE_SCOPE;
      else process.env.GATE_SCOPE = saved;
      rmSync(main, { recursive: true, force: true });
      rmSync(worktree, { recursive: true, force: true });
    }
  });

  it("lets an exported shell value win over .env and does not forward unrelated secrets", async () => {
    const root = repo(
      '[gates]\nshow = "printf \'%s|%s\' \\"$GATE_SHELL\\" \\"${UNRELATED_SECRET:-missing}\\""\n',
    );
    const savedShell = process.env.GATE_SHELL;
    const savedSecret = process.env.UNRELATED_SECRET;
    try {
      process.env.GATE_SHELL = "from shell";
      process.env.UNRELATED_SECRET = "must-not-reach-gate";
      writeFileSync(join(root, ".env"), "GATE_SHELL=from-dotenv\n", "utf8");
      const result = await runGate(root, root, "gate:show");
      assert.equal(result.passed, true, result.results[0].output);
      assert.equal(result.results[0].output, "from shell|missing");
    } finally {
      if (savedShell === undefined) delete process.env.GATE_SHELL;
      else process.env.GATE_SHELL = savedShell;
      if (savedSecret === undefined) delete process.env.UNRELATED_SECRET;
      else process.env.UNRELATED_SECRET = savedSecret;
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("ignores a malformed .env instead of breaking the gate", async () => {
    const root = repo('[gates]\nshow = "echo ok"\n');
    try {
      writeFileSync(join(root, ".env"), "BROKEN='unterminated\n", "utf8");
      const result = await runGate(root, root, "gate:show");
      assert.equal(result.passed, true, result.results[0].output);
      assert.match(result.results[0].output, /ok/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
