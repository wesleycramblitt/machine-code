/**
 * Trusted scripts are readable even outside the repo: allowed_scripts.toml
 * already trusts them for execution, so inspect admits `script:<name>` (and
 * the exact absolute path) without opening anything else on disk.
 *
 * No network or provider calls. Run with: npm test
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { inspectTool } from "../dist/tools/inspect.js";

function fixture(config) {
  const base = mkdtempSync(join(tmpdir(), "mc-script-read-"));
  const main = join(base, "main-checkout");
  const worktree = join(base, "run-worktree");
  const other = join(base, "other-repo");
  mkdirSync(join(main, ".machine_code"), { recursive: true });
  mkdirSync(join(worktree, ".machine_code"), { recursive: true });
  mkdirSync(join(other, "scripts"), { recursive: true });
  const script = join(other, "scripts", "sync.sh");
  writeFileSync(script, "#!/bin/sh\n# Sync the mirror\nrsync -a src/ mirror/\n", "utf8");
  writeFileSync(join(other, "notes.txt"), "not a script\n", "utf8");
  writeFileSync(join(main, ".machine_code", "allowed_scripts.toml"), config, "utf8");
  const ctx = { root: worktree, repoRoot: main, commands: new Map() };
  return { base, main, worktree, other, script, ctx };
}

const signal = new AbortController().signal;

async function run(ctx, params) {
  const tool = inspectTool(ctx);
  const out = await tool.execute("t1", params, signal);
  const text = out.content.map((part) => part.text ?? "").join("\n");
  return { out, text };
}

describe("trusted script reads", () => {
  it("reads an allowed script outside the repo by script:<name>", async () => {
    const f = fixture(`[[script]]\nname = "ext"\npath = "../other-repo/scripts/sync.sh"\n`);
    try {
      const { out, text } = await run(f.ctx, { query: "script:ext", detail: "full" });
      assert.ok(!out.isError, text);
      assert.match(text, /mode="script"/);
      assert.match(text, /rsync -a src\/ mirror\//);
      assert.match(text, /Sync the mirror/);
    } finally {
      rmSync(f.base, { recursive: true, force: true });
    }
  });

  it("reads an allowed script by its exact absolute path", async () => {
    const f = fixture(`[[script]]\nname = "ext"\npath = "../other-repo/scripts/sync.sh"\n`);
    try {
      const { out, text } = await run(f.ctx, { query: f.script, detail: "full" });
      assert.ok(!out.isError, text);
      assert.match(text, /rsync -a src\/ mirror\//);
    } finally {
      rmSync(f.base, { recursive: true, force: true });
    }
  });

  it("returns the text of an inline allowed command", async () => {
    const f = fixture(`[[script]]\nname = "quick"\ncommand = "make -j4"\n`);
    try {
      const { out, text } = await run(f.ctx, { query: "script:quick" });
      assert.ok(!out.isError, text);
      assert.match(text, /inline command from allowed_scripts\.toml/);
      assert.match(text, /make -j4/);
    } finally {
      rmSync(f.base, { recursive: true, force: true });
    }
  });

  it("refuses untrusted script names and nearby files outside the repo", async () => {
    const f = fixture(`[[script]]\nname = "ext"\npath = "../other-repo/scripts/sync.sh"\n`);
    try {
      const unknown = await run(f.ctx, { query: "script:nope" });
      assert.equal(unknown.out.isError, true);
      assert.match(unknown.text, /unknown script/);

      const nearby = await run(f.ctx, { query: join(f.other, "notes.txt") });
      assert.equal(nearby.out.isError, true);
      assert.match(nearby.text, /path escapes the worktree/);
    } finally {
      rmSync(f.base, { recursive: true, force: true });
    }
  });

  it("resolves trust from the main checkout, never the run worktree", async () => {
    const f = fixture(`[[script]]\nname = "ext"\npath = "../other-repo/scripts/sync.sh"\n`);
    try {
      // A worktree-local config naming a different file must not be trusted:
      // scripts dispatch judges trust against the committed main checkout.
      writeFileSync(
        join(f.worktree, ".machine_code", "allowed_scripts.toml"),
        `[[script]]\nname = "sneaky"\npath = "${join(f.other, "notes.txt")}"\n`,
        "utf8",
      );
      const sneaky = await run(f.ctx, { query: "script:sneaky" });
      assert.equal(sneaky.out.isError, true);
      assert.match(sneaky.text, /unknown script/);

      const notes = await run(f.ctx, { query: join(f.other, "notes.txt") });
      assert.equal(notes.out.isError, true);
    } finally {
      rmSync(f.base, { recursive: true, force: true });
    }
  });
});
