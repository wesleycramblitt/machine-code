/**
 * The inspect tool must not silently pretend to search the reference store.
 * `target:"references"` was a legacy alias that mapped to a normal symbol
 * query; a model asking for references got a symbol result and retried with
 * different shapes. It now names the real reference command instead.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { inspectTool } from "../dist/tools/inspect.js";

describe("inspect legacy target", () => {
  it("redirects reference-store search instead of returning a symbol result", async () => {
    const root = mkdtempSync(join(tmpdir(), "mc-inspect-target-"));
    try {
      const tool = inspectTool({ root });
      const out = await tool.execute(
        "t1",
        { query: "resolveExternalRead", target: "references" },
        new AbortController().signal,
      );
      assert.equal(out.isError, true);
      const text = out.content.map((part) => part.text ?? "").join("\n");
      assert.match(text, /does not search the reference store/);
      assert.match(text, /reference:find/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("inspect external mounts", () => {
  it("reads descriptors from the main checkout, not the run worktree", async () => {
    const main = mkdtempSync(join(tmpdir(), "mc-external-main-"));
    const worktree = mkdtempSync(join(tmpdir(), "mc-external-worktree-"));
    try {
      mkdirSync(join(main, "external"));
      const source = join(main, "mounted-file.txt");
      writeFileSync(source, "mounted body\n", "utf8");
      writeFileSync(
        join(main, "external", "mount.md"),
        `source: ${source}\ndescription: test\n`,
        "utf8",
      );

      const tool = inspectTool({ root: worktree, repoRoot: main, commands: new Map() });
      const out = await tool.execute(
        "t1",
        { query: "external:mount" },
        new AbortController().signal,
      );
      assert.ok(!out.isError);
      assert.match(out.content.map((part) => part.text ?? "").join("\n"), /mounted body/);
    } finally {
      rmSync(main, { recursive: true, force: true });
      rmSync(worktree, { recursive: true, force: true });
    }
  });
});
