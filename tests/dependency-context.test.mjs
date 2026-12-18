/**
 * Satisfied dependencies are the ones a build run may inline as background
 * context. Done issues and researched ideas count; missing or pending ones do
 * not.
 *
 * No network or provider calls. Run with: npm test
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { writeIssue, findIssue } from "../dist/plan/issues.js";
import { satisfiedDepends } from "../dist/tasks/issue.js";
import { layout } from "../dist/paths.js";

describe("satisfiedDepends", () => {
  it("returns done issues and researched ideas, not pending or missing slugs", () => {
    const root = mkdtempSync(join(tmpdir(), "mc-depends-"));
    const l = layout(root);
    mkdirSync(join(root, ".machine_code"), { recursive: true });
    writeFileSync(join(root, ".machine_code", "gates.toml"), '[gates]\nbuild = "true"\n', "utf8");
    try {
      writeIssue(l, {
        kind: "features",
        slug: "dep-done",
        status: "done",
        prompt: "x".repeat(40),
        files: ["src/a.ts"],
        acceptance: ["build"],
      });
      writeIssue(l, {
        kind: "ideas",
        slug: "dep-idea",
        status: "researched",
        prompt: "x".repeat(40),
      });
      writeIssue(l, {
        kind: "features",
        slug: "dep-pending",
        prompt: "x".repeat(40),
        files: ["src/b.ts"],
        acceptance: ["build"],
      });
      writeIssue(l, {
        kind: "features",
        slug: "dependent",
        prompt: "x".repeat(40),
        files: ["src/c.ts"],
        acceptance: ["build"],
        depends: ["dep-done", "dep-idea", "dep-pending", "missing"],
        keywords: ["CartTotal"],
      });

      const dependent = findIssue(l, "dependent");
      assert.ok(dependent);
      assert.deepEqual(
        satisfiedDepends(l, dependent).map((issue) => issue.slug).sort(),
        ["dep-done", "dep-idea"],
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
