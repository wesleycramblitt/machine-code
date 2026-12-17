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

describe("inspect regex output", () => {
  it("caps a broad regex result instead of returning megabytes", async () => {
    const root = mkdtempSync(join(tmpdir(), "mc-inspect-regex-"));
    try {
      // rg caps at 60 matches per file, so the blowup needs many files
      // (the real failure: a broad regex across 37k files returned 4.2 MB).
      for (let file = 0; file < 40; file += 1) {
        const lines = Array.from(
          { length: 60 },
          (_, line) => `needle ${line} ${"x".repeat(150)}`,
        );
        writeFileSync(join(root, `big-${file}.txt`), `${lines.join("\n")}\n`, "utf8");
      }

      const tool = inspectTool({ root, commands: new Map() });
      const out = await tool.execute(
        "t1",
        { query: "needle", regex: true },
        new AbortController().signal,
      );
      const text = out.content.map((part) => part.text ?? "").join("\n");
      assert.ok(!out.isError, text);
      assert.match(text, /too broad: 40 files matched/);
      assert.match(text, /top folders:/);
      assert.match(text, /glob:"\*\.txt"/);
      assert.ok(text.length < 30_000, `result was ${text.length} chars`);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("scopes a regex to the requested glob", async () => {
    const root = mkdtempSync(join(tmpdir(), "mc-inspect-glob-"));
    try {
      mkdirSync(join(root, "src"));
      mkdirSync(join(root, "docs"));
      writeFileSync(join(root, "src", "A.java"), "NEEDLE in java\n", "utf8");
      writeFileSync(join(root, "docs", "b.md"), "NEEDLE in docs\n", "utf8");

      const tool = inspectTool({ root, commands: new Map() });
      const out = await tool.execute(
        "t1",
        { query: "NEEDLE", regex: true, glob: "*.java" },
        new AbortController().signal,
      );
      const text = out.content.map((part) => part.text ?? "").join("\n");
      assert.ok(!out.isError, text);
      assert.match(text, /src\/A\.java:1:/);
      assert.doesNotMatch(text, /docs\/b\.md/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("prefers the project's main language over doc noise", async () => {
    const root = mkdtempSync(join(tmpdir(), "mc-inspect-language-"));
    try {
      mkdirSync(join(root, "src"));
      mkdirSync(join(root, "docs"));
      // The project is Java: many source files, even if few match.
      for (let i = 0; i < 60; i += 1) {
        writeFileSync(join(root, "src", `C${i}.java`), "class C {}\n", "utf8");
      }
      for (let i = 0; i < 3; i += 1) {
        writeFileSync(join(root, "src", `Hit${i}.java`), "NEEDLE\n", "utf8");
      }
      // The broad hit set is dominated by generated docs.
      for (let i = 0; i < 40; i += 1) {
        const lines = Array.from({ length: 60 }, (_, n) => `NEEDLE ${n} ${"x".repeat(150)}`);
        writeFileSync(join(root, "docs", `d${i}.md`), `${lines.join("\n")}\n`, "utf8");
      }

      const tool = inspectTool({ root, commands: new Map() });
      const out = await tool.execute(
        "t1",
        { query: "NEEDLE", regex: true },
        new AbortController().signal,
      );
      const text = out.content.map((part) => part.text ?? "").join("\n");
      assert.ok(!out.isError, text);
      assert.match(text, /try: .*glob:"\*\.java"/);
      assert.match(text, /code extensions: \.java 3/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("inspect external mounts", () => {
  it("reads mounts.toml from the main checkout, not the run worktree", async () => {
    const main = mkdtempSync(join(tmpdir(), "mc-external-main-"));
    const worktree = mkdtempSync(join(tmpdir(), "mc-external-worktree-"));
    try {
      const source = join(main, "mounted-file.txt");
      writeFileSync(source, "mounted body\n", "utf8");
      mkdirSync(join(main, ".machine_code"), { recursive: true });
      writeFileSync(
        join(main, ".machine_code", "mounts.toml"),
        `[[mount]]\nname = "mount"\nsource = "${source}"\ndescription = "test"\n`,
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
