/**
 * machine_code — repository rules (.machine_code/RULES.md).
 *
 * A single flat Markdown file tracked in the nested repo. It carries
 * repo-specific conventions for agents: when to use which scripts, style and
 * structure choices, workflow expectations, and things not to do. The rules
 * are injected into the system prompt of every run for this repository.
 *
 * Rules are advisory prompt instructions, not a sandbox. Harness-enforced
 * boundaries (capabilities, allowed paths, script trust, gates) still apply.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Layout } from "./paths.js";

export const RULES_FILE = "RULES.md";

/** Keep one oversized rules file from crowding out the task context. */
export const RULES_MAX_CHARS = 16_000;

export interface RepoRules {
  /** Absolute path to .machine_code/RULES.md. */
  path: string;
  /** Markdown body (line endings normalized, trimmed). */
  text: string;
  /** True when the file was over RULES_MAX_CHARS and clipped. */
  truncated: boolean;
  /** Size of the untrimmed source body in characters. */
  chars: number;
}

/** Path of the repository rules file for a layout. */
export function rulesFile(layout: Layout): string {
  return join(layout.repoDir, RULES_FILE);
}

/** Read the repository rules, or null when the file is absent/empty. */
export function readRepoRules(layout: Layout): RepoRules | null {
  const path = rulesFile(layout);
  if (!existsSync(path)) return null;
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch {
    return null;
  }
  const body = raw.replace(/\r\n/g, "\n").trim();
  if (!body) return null;
  const truncated = body.length > RULES_MAX_CHARS;
  const text = truncated
    ? `${body.slice(0, RULES_MAX_CHARS).replace(/\s+$/, "")}\n` +
      `…[RULES.md truncated: ${body.length} chars exceeds ${RULES_MAX_CHARS}; move long reference material to docs]`
    : body;
  return { path, text, truncated, chars: body.length };
}

/**
 * Render the repository rules block for the system prompt, or null when there
 * are no rules. The heading and precedence note are harness-owned so repo
 * prose cannot silently override the immutable contract.
 */
export function repoRulesPrompt(layout: Layout): string | null {
  const rules = readRepoRules(layout);
  if (!rules) return null;
  return [
    "# §3 Repository rules (.machine_code/RULES.md)",
    "",
    "Repo-specific conventions for this repository. Follow them; where they are more specific than the role defaults in §2, they win. The §1 immutable contract and harness-enforced boundaries still win.",
    "",
    `<repo-rules source=".machine_code/${RULES_FILE}">`,
    rules.text,
    "</repo-rules>",
  ].join("\n");
}
