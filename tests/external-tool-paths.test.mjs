/**
 * External mounts are outside the run worktree. Once declared, they must be
 * usable through the normal path tools under the name the issue and the
 * descriptors use: `external/<mount>/<path>`. Before this, `glob` on that
 * prefix returned nothing and `inspect` fell into keyword search, so an
 * architect run concluded the mount was "not present in this worktree".
 *
 * No network or provider calls. Run with: npm test
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { inspectTool } from "../dist/tools/inspect.js";
import { globTool, grepTool } from "../dist/tools/index.js";

function fixture() {
  const base = mkdtempSync(join(tmpdir(), "mc-mount-tools-"));
  const main = join(base, "main-checkout");
  const worktree = join(base, "run-worktree");
  const mount = join(base, "geometry-repo");
  mkdirSync(join(main, "external"), { recursive: true });
  mkdirSync(join(worktree, "external"), { recursive: true });
  mkdirSync(join(mount, "docs"), { recursive: true });
  mkdirSync(join(mount, "src"), { recursive: true });
  writeFileSync(join(mount, "docs", "work-backlog.md"), "# Backlog\nGEO-01 current task\n", "utf8");
  writeFileSync(join(mount, "src", "a.cpp"), "int geo_main() { return 0; }\n", "utf8");
  const descriptor = `---\nname: geometry\nsource: ${mount}\ndescription: geometry repo\n---\n`;
  // The descriptor is committed, so the run worktree has it; the mount source
  // itself is not and never will be inside the worktree.
  for (const root of [main, worktree]) {
    writeFileSync(join(root, "external", "geometry.md"), descriptor, "utf8");
  }
  const ctx = { root: worktree, repoRoot: main, commands: new Map() };
  return { base, main, worktree, mount, ctx };
}

const signal = new AbortController().signal;

async function run(tool, params) {
  const out = await tool.execute("t1", params, signal);
  const text = out.content.map((part) => part.text ?? "").join("\n");
  return { out, text };
}

describe("external mounts through the path tools", () => {
  it("inspect reads external/<mount>/<path>", async () => {
    const f = fixture();
    try {
      const { out, text } = await run(inspectTool(f.ctx), {
        query: "external/geometry/docs/work-backlog.md",
        detail: "full",
      });
      assert.ok(!out.isError, text);
      assert.match(text, /GEO-01 current task/);
    } finally {
      rmSync(f.base, { recursive: true, force: true });
    }
  });

  it("inspect still reads the external:<mount> marker and the descriptor file", async () => {
    const f = fixture();
    try {
      const colon = await run(inspectTool(f.ctx), {
        query: "external:geometry/docs/work-backlog.md",
        detail: "full",
      });
      assert.match(colon.text, /GEO-01 current task/);

      const descriptor = await run(inspectTool(f.ctx), {
        query: "external/geometry.md",
        detail: "full",
      });
      assert.match(descriptor.text, /source:/);
      assert.match(descriptor.text, /geometry repo/);
    } finally {
      rmSync(f.base, { recursive: true, force: true });
    }
  });

  it("inspect lists every declared mount with its source", async () => {
    const f = fixture();
    try {
      const { out, text } = await run(inspectTool(f.ctx), { query: "external" });
      assert.ok(!out.isError, text);
      assert.match(text, new RegExp(`external/geometry -> ${f.mount}`));
      assert.match(text, /Read a mount as external\/<name>\/<path>/);
    } finally {
      rmSync(f.base, { recursive: true, force: true });
    }
  });

  it("inspect reports a bare mount as metadata, not a folder read", async () => {
    const f = fixture();
    try {
      const { out, text } = await run(inspectTool(f.ctx), {
        query: "external/geometry",
        detail: "full",
      });
      assert.ok(!out.isError, text);
      assert.match(text, new RegExp(`<mount name="external/geometry" source="${f.mount}">`));
      assert.match(text, /Read files as external\/geometry\/<path>/);
    } finally {
      rmSync(f.base, { recursive: true, force: true });
    }
  });

  it("glob searches a mount named in the pattern", async () => {
    const f = fixture();
    try {
      const { text } = await run(globTool(f.ctx), { pattern: "external/geometry/**/*.md" });
      assert.match(text, /external\/geometry\/docs\/work-backlog\.md/);
    } finally {
      rmSync(f.base, { recursive: true, force: true });
    }
  });

  it("glob searches a mount named in path", async () => {
    const f = fixture();
    try {
      const { text } = await run(globTool(f.ctx), {
        pattern: "**/*.md",
        path: "external/geometry",
      });
      assert.match(text, /external\/geometry\/docs\/work-backlog\.md/);
    } finally {
      rmSync(f.base, { recursive: true, force: true });
    }
  });

  it("glob maps a mount name under the external dir", async () => {
    const f = fixture();
    try {
      const { text } = await run(globTool(f.ctx), {
        pattern: "geometry/**/*.md",
        path: "external",
      });
      assert.match(text, /external\/geometry\/docs\/work-backlog\.md/);
    } finally {
      rmSync(f.base, { recursive: true, force: true });
    }
  });

  it("grep searches a mount and labels results by mount path", async () => {
    const f = fixture();
    try {
      const { text } = await run(grepTool(f.ctx), {
        pattern: "GEO-01",
        path: "external/geometry",
      });
      assert.match(text, /^external\/geometry\/docs\/work-backlog\.md:\d+:GEO-01/m);
    } finally {
      rmSync(f.base, { recursive: true, force: true });
    }
  });

  it("grep scopes to a subdirectory of a mount", async () => {
    const f = fixture();
    try {
      const { text } = await run(grepTool(f.ctx), {
        pattern: "GEO-01",
        path: "external/geometry/docs",
      });
      assert.match(text, /^external\/geometry\/docs\/work-backlog\.md:\d+:GEO-01/m);
    } finally {
      rmSync(f.base, { recursive: true, force: true });
    }
  });

  it("glob accepts the absolute source path named by the descriptor", async () => {
    const f = fixture();
    try {
      const { text } = await run(globTool(f.ctx), { pattern: "**/*.md", path: f.mount });
      assert.match(text, /external\/geometry\/docs\/work-backlog\.md/);
    } finally {
      rmSync(f.base, { recursive: true, force: true });
    }
  });

  it("glob labels an absolute mount subdirectory by mount path", async () => {
    const f = fixture();
    try {
      const { text } = await run(globTool(f.ctx), {
        pattern: "*.md",
        path: join(f.mount, "docs"),
      });
      assert.match(text, /external\/geometry\/docs\/work-backlog\.md/);
    } finally {
      rmSync(f.base, { recursive: true, force: true });
    }
  });

  it("grep accepts the absolute source path named by the descriptor", async () => {
    const f = fixture();
    try {
      const { text } = await run(grepTool(f.ctx), {
        pattern: "GEO-01",
        path: f.mount,
      });
      assert.match(text, /^external\/geometry\/docs\/work-backlog\.md:\d+:GEO-01/m);
    } finally {
      rmSync(f.base, { recursive: true, force: true });
    }
  });

  it("does not invent a mount for an undeclared external prefix", async () => {
    const f = fixture();
    try {
      const { text } = await run(globTool(f.ctx), { pattern: "external/missing/**/*.md" });
      assert.match(text, /no files match/);
    } finally {
      rmSync(f.base, { recursive: true, force: true });
    }
  });
});
