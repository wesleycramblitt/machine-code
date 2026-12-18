/**
 * Acceptance gates must prove the work they gate.
 *
 * A feature/bug carrying the curation gate would "pass" without code existing
 * (observed: the architect filing `acceptance: issue-curation:verify` on
 * features). The plan layer refuses it on create and update; the curation
 * gate re-checks issues created by other paths.
 *
 * No network or provider calls. Run with: npm test
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  writeIssue,
  updateIssueContents,
  gateErrors,
  normalizeAcceptance,
  cyclicDepends,
  findIssue,
} from "../dist/plan/issues.js";
import { issueCurationVerifyCommand } from "../dist/commands/issue-curation.js";
import { issueToTaskPacket } from "../dist/tasks/issue.js";
import { resolveGates } from "../dist/verify.js";
import { layout } from "../dist/paths.js";

function repo() {
  const root = mkdtempSync(join(tmpdir(), "mc-gate-accept-"));
  mkdirSync(join(root, ".machine_code"), { recursive: true });
  writeFileSync(
    join(root, ".machine_code", "gates.toml"),
    '[gates]\nbuild = "true"\ntest = "true"\n',
    "utf8",
  );
  return { root, l: layout(root) };
}

describe("gateErrors", () => {
  it("rejects curation gates on features and bugs", () => {
    for (const kind of ["features", "bugs"]) {
      const errors = gateErrors(kind, ["issue-curation:verify"]);
      assert.equal(errors.length, 1);
      assert.match(errors[0], /proves a curation run/);
      assert.equal(gateErrors(kind, ["reference:verify"]).length, 1);
    }
  });

  it("allows declared gates on features/bugs and curation gates on ideas", () => {
    assert.deepEqual(gateErrors("features", ["build", "test"], ["build", "test"]), []);
    assert.deepEqual(gateErrors("ideas", ["issue-curation:verify"]), []);
    assert.deepEqual(gateErrors("references", ["reference:verify"]), []);
  });

  it("rejects a gate the repo does not declare", () => {
    const unknown = gateErrors("features", ["script:build", "buil"], ["build"]);
    assert.equal(unknown.length, 2);
    assert.match(unknown[0], /not a gate in this repo/);
    assert.match(unknown[0], /not commands/);
    assert.match(unknown[1], /gates\.toml: build/);
    const prefixed = gateErrors("features", ["gate:build"], ["build"]);
    assert.equal(prefixed.length, 1);
    assert.match(prefixed[0], /use "build"/);
  });

  it("rejects build gates on ideas and references", () => {
    assert.equal(gateErrors("ideas", ["build"]).length, 1);
    assert.match(gateErrors("ideas", ["build"])[0], /not a curation gate/);
    assert.equal(gateErrors("references", ["build"]).length, 1);
    assert.match(gateErrors("references", ["build"])[0], /not a reference gate/);
  });

  it("trims gate names without renaming them", () => {
    assert.deepEqual(normalizeAcceptance([" build ", "", "test"]), ["build", "test"]);
  });
});

describe("cyclicDepends", () => {
  it("finds a mutual cycle and ignores self/unknown edges", () => {
    const cycles = cyclicDepends([
      { slug: "a", depends: ["b", "a", "missing"] },
      { slug: "b", depends: ["a"] },
      { slug: "c", depends: ["a"] },
      { slug: "d", depends: ["d", "missing"] },
    ]);
    assert.deepEqual(cycles, ["a", "b"]);
  });

  it("finds a longer cycle", () => {
    assert.deepEqual(
      cyclicDepends([
        { slug: "a", depends: ["b"] },
        { slug: "b", depends: ["c"] },
        { slug: "c", depends: ["a"] },
      ]),
      ["a", "b", "c"],
    );
  });
});

describe("writeIssue", () => {
  it("refuses a feature whose acceptance is the curation gate", () => {
    const { root, l } = repo();
    try {
      assert.throws(
        () =>
          writeIssue(l, {
            kind: "features",
            slug: "bad-gate",
            prompt: "x".repeat(240),
            files: ["src/a.ts"],
            acceptance: ["issue-curation:verify"],
          }),
        /proves a curation run, not a build/,
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("refuses files: on an idea", () => {
    const { root, l } = repo();
    try {
      assert.throws(
        () =>
          writeIssue(l, {
            kind: "ideas",
            slug: "idea-with-files",
            prompt: "x".repeat(240),
            files: ["src/a.ts"],
          }),
        /ideas carry no files|not implementation-ready/,
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("refuses a build gate on an idea", () => {
    const { root, l } = repo();
    try {
      assert.throws(
        () =>
          writeIssue(l, {
            kind: "ideas",
            slug: "idea-with-build",
            prompt: "x".repeat(240),
            acceptance: ["build"],
          }),
        /not a curation gate/,
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("forces issue-curation:verify when an idea has no gate", () => {
    const { root, l } = repo();
    try {
      const idea = writeIssue(l, {
        kind: "ideas",
        slug: "plain-idea",
        prompt: "x".repeat(240),
      });
      assert.deepEqual(idea.acceptance, ["issue-curation:verify"]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("still writes a normal feature", () => {
    const { root, l } = repo();
    try {
      const issue = writeIssue(l, {
        kind: "features",
        slug: "good-gate",
        prompt: "x".repeat(240),
        files: ["src/a.ts"],
        acceptance: ["build"],
      });
      assert.deepEqual(issue.acceptance, ["build"]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("resolveGates", () => {
  it("keeps an idea on the curation gate even when the file still says gate:build", () => {
    const packet = {
      id: "idea",
      kind: "ideas",
      goal: "x",
      context: [],
      constraints: [],
      acceptance: [{ command: "gate:build" }],
    };
    assert.deepEqual(resolveGates(packet), [
      { command: "issue-curation:verify", args: {}, required: true },
    ]);
  });

  it("keeps a reference on the reference gate", () => {
    const packet = {
      id: "ref",
      kind: "references",
      goal: "x",
      context: [],
      constraints: [],
      acceptance: [{ command: "gate:build" }],
    };
    assert.deepEqual(resolveGates(packet), [
      { command: "reference:verify", args: {}, required: true },
    ]);
  });

  it("prefixes a bare gate name for a feature", () => {
    const packet = issueToTaskPacket({
      slug: "feature",
      kind: "features",
      prompt: "x",
      title: "x",
      tags: [],
      keywords: [],
      references: [],
      verify: ["build"],
      acceptance: ["build"],
      verification: "direct",
    });
    assert.deepEqual(resolveGates(packet), [
      { command: "gate:build", args: {}, required: true },
    ]);
  });

  it("dispatches an already-prefixed legacy entry as written", () => {
    const packet = {
      id: "feature",
      kind: "features",
      goal: "x",
      context: [],
      constraints: [],
      acceptance: [{ command: "gate:build" }],
    };
    assert.deepEqual(resolveGates(packet), [
      { command: "gate:build", args: {}, required: true },
    ]);
  });
});

describe("issue-curation:verify quality", () => {
  it("rejects a changed feature without keywords and passes after they are added", async () => {
    const { root, l } = repo();
    const runDir = mkdtempSync(join(tmpdir(), "mc-gate-run-"));
    try {
      const issue = writeIssue(l, {
        kind: "features",
        slug: "thin-feature",
        prompt: "x".repeat(240),
        files: ["src/a.ts"],
        acceptance: ["build"],
      });
      writeFileSync(join(runDir, "issues-changed.json"), JSON.stringify([issue.rel]), "utf8");
      const ctx = { root, repoRoot: root, runDir };
      const missing = await issueCurationVerifyCommand.handler({}, ctx);
      assert.equal(missing.isError, true);
      assert.match(missing.text, /missing keywords/);

      updateIssueContents(l, "thin-feature", { prompt: issue.body, keywords: ["CartTotal"] });
      const passed = await issueCurationVerifyCommand.handler({}, ctx);
      assert.equal(passed.isError, false);
    } finally {
      rmSync(runDir, { recursive: true, force: true });
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("updateIssueContents", () => {
  it("refuses to move a curation gate onto an existing feature", () => {
    const { root, l } = repo();
    try {
      writeIssue(l, { kind: "features", slug: "existing", prompt: "x".repeat(240), files: ["src/a.ts"], acceptance: ["build"] });
      assert.throws(
        () => updateIssueContents(l, "existing", { prompt: "y".repeat(240), acceptance: ["issue-curation:verify"] }),
        /proves a curation run, not a build/,
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("refuses files: on an existing idea", () => {
    const { root, l } = repo();
    try {
      writeIssue(l, { kind: "ideas", slug: "idea", prompt: "x".repeat(240) });
      assert.throws(
        () => updateIssueContents(l, "idea", { prompt: "y".repeat(240), files: ["src/a.ts"] }),
        /ideas carry no files|not implementation-ready/,
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("forces the curation gate when an idea's acceptance is cleared", () => {
    const { root, l } = repo();
    try {
      writeIssue(l, { kind: "ideas", slug: "idea", prompt: "x".repeat(240) });
      const updated = updateIssueContents(l, "idea", { prompt: "y".repeat(240), acceptance: [] });
      assert.deepEqual(updated.acceptance, ["issue-curation:verify"]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
