/**
 * Gate self-run refusal tests.
 *
 * Gates run after finish via runCommand directly. The model must not run
 * them mid-run: an early issue-curation:verify failure ("nothing changed yet")
 * teaches verify-avoidance, and Makefile gate runs in a build loop. Both are
 * refused with a redirect to finish; describe/list stay available.
 *
 * Repo scripts are not gates: HEAD repo-root scripts are runnable
 * operational commands for code:write roles (engineer, sudo) with an argv
 * vector, executed from the caller's root — the worktree copy of the
 * script never executes. Read-only roles are refused. Issue creation
 * is architect-only (issue:write) — local or in a mounted repo; an
 * engineer does cross-repo work with scripts, never by filing issues.
 *
 * No network or provider calls. Run with: npm test
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { commandTool } from "../dist/tools/index.js";
import { CORE_COMMANDS } from "../dist/commands/registry.js";
import { issueCommands } from "../dist/commands/issues.js";
import { scriptCommands } from "../dist/commands/scripts.js";

function commandsFor(root) {
  return new Map([...CORE_COMMANDS, ...issueCommands(root).map((spec) => [spec.name, spec])]);
}

function withScripts(root) {
  return new Map([...commandsFor(root), ...scriptCommands(root)]);
}

function engineerCtx(repoRoot, worktreeRoot) {
  return {
    root: worktreeRoot,
    repoRoot,
    commands: withScripts(repoRoot),
    tools: ["command"],
    allowMutations: true,
    capabilities: ["code:read", "code:write", "context:inherit", "run:read"],
  };
}

function writeHelloScript(dir, marker) {
  mkdirSync(join(dir, "scripts"), { recursive: true });
  const file = join(dir, "scripts", "hello.sh");
  writeFileSync(
    file,
    `#!/bin/sh\necho "marker=${marker}"\necho "script=$0"\necho "cwd=$PWD"\nfor a in "$@"; do echo "arg:$a"; done\n`,
    "utf8",
  );
  chmodSync(file, 0o755);
  return file;
}

function researchCtx(root) {
  return {
    root,
    commands: CORE_COMMANDS,
    tools: ["command"],
    allowMutations: false,
    capabilities: ["code:read", "context:inherit", "issue:write"],
  };
}

describe("gate self-run refusal", () => {
  it("refuses issue-curation:verify runs with a finish redirect", async () => {
    const root = mkdtempSync(join(tmpdir(), "mc-gate-"));
    try {
      const tool = commandTool(researchCtx(root));
      const out = await tool.execute(
        "t1",
        { action: "run", name: "issue-curation:verify", args: {} },
        new AbortController().signal,
      );
      assert.equal(out.isError, true);
      assert.match(out.content.map((c) => c.text ?? "").join("\n"), /runs in gates after finish/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("refuses reference:verify runs with a finish redirect", async () => {
    const root = mkdtempSync(join(tmpdir(), "mc-gate-"));
    try {
      const tool = commandTool(researchCtx(root));
      const out = await tool.execute(
        "t1",
        { action: "run", name: "reference:verify", args: {} },
        new AbortController().signal,
      );
      assert.equal(out.isError, true);
      assert.match(out.content.map((c) => c.text ?? "").join("\n"), /runs in gates after finish/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("lets idea:write create only Idea issues", async () => {
    const root = mkdtempSync(join(tmpdir(), "mc-idea-write-"));
    try {
      const tool = commandTool({
        root,
        repoRoot: root,
        commands: commandsFor(root),
        tools: ["command"],
        allowMutations: false,
        capabilities: ["code:read", "idea:write"],
      });
      const signal = new AbortController().signal;
      const feature = await tool.execute(
        "t1",
        {
          action: "run",
          name: "issue:create",
          args: {
            kind: "features",
            slug: "not-allowed",
            prompt: "x".repeat(240),
            files: "src/a.ts",
            acceptance: "build",
          },
        },
        signal,
      );
      assert.equal(feature.isError, true);
      assert.match(feature.content.map((c) => c.text ?? "").join("\n"), /may only create Idea issues/);

      const idea = await tool.execute(
        "t2",
        {
          action: "run",
          name: "issue:create",
          args: { kind: "ideas", slug: "allowed-idea", prompt: "x".repeat(40) },
        },
        signal,
      );
      assert.ok(!idea.isError);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("refuses gate runs with a finish redirect", async () => {
    const root = mkdtempSync(join(tmpdir(), "mc-gate-"));
    try {
      const tool = commandTool(engineerCtx(root, root));
      const out = await tool.execute(
        "t1",
        { action: "run", name: "gate:build", args: {} },
        new AbortController().signal,
      );
      assert.equal(out.isError, true);
      assert.match(out.content.map((c) => c.text ?? "").join("\n"), /cannot run gates/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("runs the trusted worktree copy so paths resolve inside the run tree", async () => {
    const repoRoot = mkdtempSync(join(tmpdir(), "mc-script-repo-"));
    const worktree = mkdtempSync(join(tmpdir(), "mc-script-wt-"));
    try {
      writeHelloScript(repoRoot, "HEAD");
      writeFileSync(
        join(repoRoot, ".machine_code.toml.tmp"),
        "",
        "utf8",
      );
      mkdirSync(join(repoRoot, ".machine_code"), { recursive: true });
      writeFileSync(
        join(repoRoot, ".machine_code", "allowed_scripts.toml"),
        "[[script]]\npath = \"scripts/hello.sh\"\n",
        "utf8",
      );
      // Commit the script so HEAD has a blob to compare against.
      const git = (...args) =>
        execFileSync("git", args, { cwd: repoRoot, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
      git("init", "-q", "-b", "main");
      git("add", "-A");
      git("-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "-m", "base");
      // The worktree copy is byte-identical to HEAD: it executes, and $0 is
      // the worktree path, so a script's own dirname lands in the run tree.
      writeHelloScript(worktree, "HEAD");

      const tool = commandTool(engineerCtx(repoRoot, worktree));
      const out = await tool.execute(
        "t1",
        { action: "run", name: "script:hello", args: { argv: ["session name", "--voice", "claire"] } },
        new AbortController().signal,
      );
      const text = out.content.map((c) => c.text ?? "").join("\n");
      assert.ok(!out.isError, text);
      assert.match(text, /marker=HEAD/);
      assert.match(text, new RegExp(`script=${realpathSync(join(worktree, "scripts", "hello.sh"))}`));
      assert.match(text, new RegExp(`cwd=${realpathSync(worktree)}`));
      assert.match(text, /arg:session name/);
      assert.match(text, /arg:--voice/);
      assert.match(text, /arg:claire/);
    } finally {
      rmSync(repoRoot, { recursive: true, force: true });
      rmSync(worktree, { recursive: true, force: true });
    }
  });

  it("refuses a worktree script that differs from its committed version", async () => {
    const repoRoot = mkdtempSync(join(tmpdir(), "mc-script-drift-"));
    const worktree = mkdtempSync(join(tmpdir(), "mc-script-drift-wt-"));
    try {
      writeHelloScript(repoRoot, "HEAD");
      mkdirSync(join(repoRoot, ".machine_code"), { recursive: true });
      writeFileSync(
        join(repoRoot, ".machine_code", "allowed_scripts.toml"),
        "[[script]]\npath = \"scripts/hello.sh\"\n",
        "utf8",
      );
      const git = (...args) =>
        execFileSync("git", args, { cwd: repoRoot, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
      git("init", "-q", "-b", "main");
      git("add", "-A");
      git("-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "-m", "base");
      // An agent-edited copy must not execute until it is committed.
      writeHelloScript(worktree, "WORKTREE-COPY");

      const tool = commandTool(engineerCtx(repoRoot, worktree));
      const out = await tool.execute("t1", { action: "run", name: "script:hello", args: {} }, new AbortController().signal);
      const text = out.content.map((c) => c.text ?? "").join("\n");
      assert.equal(out.isError, true);
      assert.match(text, /differs from its committed version/);
      assert.ok(!text.includes("WORKTREE-COPY"));
    } finally {
      rmSync(repoRoot, { recursive: true, force: true });
      rmSync(worktree, { recursive: true, force: true });
    }
  });

  it("blocks scripts that are not listed in allowed_scripts.toml", async () => {
    const repoRoot = mkdtempSync(join(tmpdir(), "mc-script-untrusted-"));
    try {
      writeHelloScript(repoRoot, "HEAD");
      const tool = commandTool(engineerCtx(repoRoot, repoRoot));
      const out = await tool.execute("t1", { action: "run", name: "script:hello", args: {} }, new AbortController().signal);
      assert.equal(out.isError, true);
      assert.match(out.content.map((c) => c.text ?? "").join("\n"), /is blocked/);
    } finally {
      rmSync(repoRoot, { recursive: true, force: true });
    }
  });

  it("refuses repo scripts for read-only roles without code:write", async () => {
    const root = mkdtempSync(join(tmpdir(), "mc-script-ro-"));
    try {
      writeHelloScript(root, "HEAD");
      const tool = commandTool({
        root,
        repoRoot: root,
        commands: withScripts(root),
        tools: ["command"],
        allowMutations: false,
        capabilities: ["code:read", "context:inherit", "issue:write", "run:read"],
      });
      const out = await tool.execute(
        "t1",
        { action: "run", name: "script:hello", args: { argv: [] } },
        new AbortController().signal,
      );
      assert.equal(out.isError, true);
      assert.match(out.content.map((c) => c.text ?? "").join("\n"), /requires code:write/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("refuses engineer issue creation locally and in mounts; architect may file in a mount", async () => {
    const repoRoot = mkdtempSync(join(tmpdir(), "mc-mount-repo-"));
    const mountRoot = mkdtempSync(join(tmpdir(), "mc-mount-other-"));
    const worktree = mkdtempSync(join(tmpdir(), "mc-mount-wt-"));
    try {
      mkdirSync(join(mountRoot, ".git"), { recursive: true });
      mkdirSync(join(mountRoot, ".machine_code", "issues", "features", "todo"), { recursive: true });
      writeFileSync(join(mountRoot, ".machine_code", "gates.toml"), '[gates]\nbuild = "true"\n', "utf8");
      mkdirSync(join(repoRoot, ".machine_code"), { recursive: true });
      writeFileSync(
        join(repoRoot, ".machine_code", "mounts.toml"),
        `[[mount]]\nname = "Other"\nsource = "${mountRoot}"\n`,
        "utf8",
      );
      const args = {
        kind: "features",
        slug: "remote-thing",
        prompt:
          "Regenerate the claire voice clips with the chatterbox backend and sync them into the VaM install. " +
          "The pipeline lives in the mounted repo; run it from there and verify the clips land in the shared mirror.",
        files: "tools/generate.py",
        keywords: "chatterbox, claire voice",
        acceptance: "build",
      };
      const signal = new AbortController().signal;
      const tool = commandTool(engineerCtx(repoRoot, worktree));

      const local = await tool.execute("t1", { action: "run", name: "issue:create", args }, signal);
      assert.equal(local.isError, true);
      assert.match(local.content.map((c) => c.text ?? "").join("\n"), /requires issue:write/);

      const remoteDenied = await tool.execute(
        "t2",
        { action: "run", name: "issue:create", args: { ...args, mount: "Other" } },
        signal,
      );
      assert.equal(remoteDenied.isError, true);
      assert.match(remoteDenied.content.map((c) => c.text ?? "").join("\n"), /requires issue:write/);
      assert.deepEqual(
        readdirSync(join(mountRoot, ".machine_code", "issues", "features", "todo")),
        [],
      );

      const architect = commandTool({
        root: repoRoot,
        repoRoot,
        commands: commandsFor(repoRoot),
        tools: ["command"],
        allowMutations: false,
        capabilities: ["code:read", "context:inherit", "issue:write", "run:read"],
      });
      const remote = await architect.execute(
        "t3",
        { action: "run", name: "issue:create", args: { ...args, mount: "Other" } },
        signal,
      );
      assert.ok(!remote.isError, remote.content.map((c) => c.text ?? "").join("\n"));
      assert.match(remote.content.map((c) => c.text ?? "").join("\n"), /on mount Other/);
      const written = readdirSync(join(mountRoot, ".machine_code", "issues", "features", "todo"));
      assert.ok(written.some((name) => name.includes("remote-thing")), written.join(", "));
      assert.ok(!existsSync(join(repoRoot, ".machine_code", "issues", "features", "todo", "remote-thing.md")));
    } finally {
      rmSync(repoRoot, { recursive: true, force: true });
      rmSync(mountRoot, { recursive: true, force: true });
      rmSync(worktree, { recursive: true, force: true });
    }
  });

  it("still allows describing the gate", async () => {
    const root = mkdtempSync(join(tmpdir(), "mc-gate-"));
    try {
      const tool = commandTool(researchCtx(root));
      const out = await tool.execute(
        "t1",
        { action: "describe", name: "issue-curation:verify" },
        new AbortController().signal,
      );
      assert.ok(!out.isError);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
