/**
 * Repository rules: a flat .machine_code/RULES.md is injected into every
 * agent's system prompt for that repository.
 *
 * No network or provider calls. Run with: npm test
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { layout } from "../dist/paths.js";
import { RULES_MAX_CHARS, readRepoRules, repoRulesPrompt, rulesFile } from "../dist/rules.js";
import { resolveAgent } from "../dist/agents/config.js";

function repo() {
  const root = mkdtempSync(join(tmpdir(), "mc-rules-test-"));
  mkdirSync(join(root, ".machine_code"), { recursive: true });
  return root;
}

describe("repository rules", () => {
  it("reads .machine_code/RULES.md and renders a prompt block", () => {
    const root = repo();
    try {
      const l = layout(root);
      assert.equal(rulesFile(l), join(root, ".machine_code", "RULES.md"));
      writeFileSync(rulesFile(l), "\r\n# House rules\r\n\r\nRun script:gen when assets change.\r\n", "utf8");
      const rules = readRepoRules(l);
      assert.ok(rules);
      assert.equal(rules.text, "# House rules\n\nRun script:gen when assets change.");
      assert.equal(rules.truncated, false);
      const block = repoRulesPrompt(l);
      assert.match(block, /§3 Repository rules/);
      assert.match(block, /<repo-rules source="\.machine_code\/RULES\.md">/);
      assert.match(block, /Run script:gen when assets change\./);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("is optional: no file produces no prompt block", () => {
    const root = repo();
    try {
      const l = layout(root);
      assert.equal(readRepoRules(l), null);
      assert.equal(repoRulesPrompt(l), null);
      writeFileSync(rulesFile(l), "  \n\t\n", "utf8");
      assert.equal(repoRulesPrompt(l), null);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("caps oversized rules and names the truncation", () => {
    const root = repo();
    try {
      const l = layout(root);
      writeFileSync(rulesFile(l), "x".repeat(RULES_MAX_CHARS + 500), "utf8");
      const rules = readRepoRules(l);
      assert.ok(rules);
      assert.equal(rules.truncated, true);
      assert.equal(rules.chars, RULES_MAX_CHARS + 500);
      assert.match(rules.text, /RULES\.md truncated/);
      assert.ok(rules.text.length < RULES_MAX_CHARS + 200);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("injects rules into every role's resolved prompt", () => {
    const root = repo();
    try {
      const l = layout(root);
      writeFileSync(rulesFile(l), "Never edit generated files under dist/ by hand.\n", "utf8");
      for (const role of ["architect", "engineer", "sudo", "question", "reference"]) {
        const resolved =
          role === "engineer"
            ? resolveAgent(l, role, { verification: "direct" })
            : resolveAgent(l, role);
        assert.match(resolved.prompt, /§3 Repository rules/, role);
        assert.match(resolved.prompt, /Never edit generated files under dist\/ by hand\./, role);
        assert.equal(resolved.def.prompt, resolved.prompt, role);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("leaves prompts unchanged when no rules file exists", () => {
    const root = repo();
    try {
      const l = layout(root);
      const resolved = resolveAgent(l, "engineer", { verification: "direct" });
      assert.doesNotMatch(resolved.prompt, /Repository rules/);
      assert.doesNotMatch(resolved.prompt, /<repo-rules/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
