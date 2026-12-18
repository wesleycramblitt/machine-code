/**
 * Agent roster scoping tests.
 *
 * A role with `only_repos` is project-local: it must appear in the matching
 * checkout and nowhere else. `improvement` is scoped to machine_code, so the
 * machine_code checkout lists it and a neutral directory does not.
 *
 * No network or provider calls. Run with: npm test
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const agentsUrl = pathToFileURL(join(repoRoot, "dist", "agents.js")).href;
const script = `import(${JSON.stringify(agentsUrl)}).then((m) => console.log(m.AGENT_NAMES.join(",")))`;

function namesFrom(cwd) {
  return execFileSync(process.execPath, ["-e", script], { cwd, encoding: "utf8" }).trim().split(",");
}

describe("agent roster", () => {
  it("shows the project-local improvement role in the machine_code checkout", () => {
    assert.ok(namesFrom(repoRoot).includes("improvement"));
  });

  it("hides the project-local improvement role outside machine_code", () => {
    const elsewhere = mkdtempSync(join(tmpdir(), "mc-roster-"));
    try {
      assert.ok(!namesFrom(elsewhere).includes("improvement"));
    } finally {
      rmSync(elsewhere, { recursive: true, force: true });
    }
  });
});
