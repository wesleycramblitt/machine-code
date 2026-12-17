/**
 * machine_code — architect verification command.
 *
 * A deterministic gate for architect runs: checks that the run produced at
 * least one new, modified, or deleted file in the architect output paths
 * (.machine_code/issues/, reference store, documentation files). Issue changes
 * are tracked in the run dir; docs/references use a hard git check.
 */

/**
 * Which issue a changed architect path belongs to. Exact rel first; then kind
 * dir + exact filename — never a bare slug suffix, which collides across
 * kinds (features/todo/foo.md vs bugs/todo/foo.md).
 */
export function matchChangedIssue(allIssues: Issue[], file: string): Issue | undefined {
  const exact = allIssues.find((issue) => issue.rel === file);
  if (exact) return exact;
  const parts = file.split("/");
  if (parts[0] !== ".machine_code" || parts[1] !== "issues" || parts.length < 4) return undefined;
  const name = parts[parts.length - 1] ?? "";
  return allIssues.find(
    (issue) =>
      issue.kind === parts[2] &&
      issue.rel.split("/").pop() === name,
  );
}
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { CommandSpec } from "./registry.js";
import { layout } from "../paths.js";
import { cyclicDepends, gateErrors, listIssues, type Issue } from "../plan/issues.js";
import { isDocPath } from "../docs.js";
import { overlapFootprints } from "../plan/overlap.js";

/** Files outside the issue tree that satisfy curation: the reference store
 * and any documentation file (discovered by extension — see src/docs.ts). */
function isCurationPath(path: string): boolean {
  return path.startsWith("references/") || isDocPath(path);
}
const ISSUE_PREFIX = ".machine_code/issues/";

export const issueCurationVerifyCommand: CommandSpec = {
  name: "issue-curation:verify",
  description:
    "Verify that an architect run produced at least one new, modified, or deleted file in .machine_code/issues/, the reference store, or a documentation file. " +
    "Exit 0 if changes exist, 1 if nothing was created, changed, or deleted.",
  binary: "git",
  args: () => [],
  schema: {},
  readonly: true,
  timeoutMs: 10_000,
  handler: async (_args, ctx) => {
    try {
      // Issue changes are tracked by the issue commands in the run dir
      // (issues live outside git). Docs/references still use git.
      let trackedIssues: string[] = [];
      if (ctx.runDir) {
        const log = join(ctx.runDir, "issues-changed.json");
        if (existsSync(log)) {
          try {
            const parsed: unknown = JSON.parse(readFileSync(log, "utf8"));
            if (Array.isArray(parsed)) {
              trackedIssues = parsed.filter((e): e is string => typeof e === "string");
            }
          } catch {
            trackedIssues = [];
          }
        }
      }
      const gitRoot = ctx.root;
      const gitOut = (argv: string[]): string => {
        try {
          return execFileSync("git", ["-C", gitRoot, ...argv], { encoding: "utf8", timeout: 5_000 }).trim();
        } catch {
          return "";
        }
      };
      // No pathspec: documentation now lives anywhere in the tree, so the
      // changed set is filtered by predicate instead of by directory.
      const pick = (out: string): string[] => out.split("\n").filter((f) => f && isCurationPath(f));
      const untracked = pick(gitOut(["ls-files", "--others", "--exclude-standard"]));
      const staged = pick(gitOut(["diff", "--cached", "--name-only", "--diff-filter=ACMRD"]));
      const unstaged = pick(gitOut(["diff", "--name-only", "--diff-filter=ACMRD"]));
      // Files committed during the run (architect commit workflow). Compare
      // against the merge-base with origin/main so a sync merge commit does
      // not hide the branch's own changes; fall back to HEAD~1 offline.
      let committed: string[] = [];
      try {
        let committedRange = "HEAD~1";
        try {
          const base = execFileSync("git", ["-C", gitRoot, "merge-base", "HEAD", "origin/main"], {
            encoding: "utf8",
            timeout: 5_000,
            stdio: ["ignore", "pipe", "ignore"],
          }).trim();
          if (base) committedRange = `${base}..HEAD`;
        } catch {
          // No origin/main (offline or no remote): keep the HEAD~1 fallback.
        }
        committed = execFileSync("git", [
          "-C", gitRoot,
          "diff", committedRange, "--name-only", "--diff-filter=ACMRD",
        ], { encoding: "utf8", timeout: 5_000, stdio: ["ignore", "pipe", "ignore"] }).trim()
          .split("\n")
          .filter((f) => f && isCurationPath(f));
      } catch {
        // Single-commit repos have no HEAD~1; untracked/staged checks still work.
        committed = [];
      }

      const all = [
        ...trackedIssues,
        ...untracked,
        ...staged,
        ...unstaged,
        ...committed,
      ];
      const unique = [...new Set(all)].filter(Boolean);

      // Tool-guarded curation: issue files must live in a status directory.
      // A bare kind dir (e.g. .machine_code/issues/features/foo.md) is misplaced.
      const allowedIssuePrefixes = [
        ".machine_code/issues/ideas/",
        ".machine_code/issues/ideas/blocked/",
        ".machine_code/issues/features/todo/",
        ".machine_code/issues/features/needs-human-review/",
        ".machine_code/issues/features/failed-gates/",
        ".machine_code/issues/features/failed-human-review/",
        ".machine_code/issues/features/blocked/",
        ".machine_code/issues/features/done/",
        ".machine_code/issues/bugs/todo/",
        ".machine_code/issues/bugs/needs-human-review/",
        ".machine_code/issues/bugs/failed-gates/",
        ".machine_code/issues/bugs/failed-human-review/",
        ".machine_code/issues/bugs/blocked/",
        ".machine_code/issues/bugs/done/",
        ".machine_code/issues/references/todo/",
        ".machine_code/issues/references/done/",
      ];
      const misplaced = unique.filter(
        (f) => f.startsWith(ISSUE_PREFIX) && !allowedIssuePrefixes.some((p) => f.startsWith(p)),
      );
      if (misplaced.length > 0) {
        return {
          text: `issue-curation:verify failed — issues must live in todo, needs-human-review, failed-gates, failed-human-review, blocked, done, or ideas dirs: ${misplaced.join(", ")}`,
          isError: true,
        };
      }

      if (unique.length === 0) {
        return {
          text: "issue-curation:verify failed — no new, modified, or deleted files in .machine_code/issues/, the reference store, or a documentation file",
          isError: true,
        };
      }

      // Same-file issues must be sequenced. Research creates issues in this
      // run; if a new/changed issue declares an overlapping `files:` footprint
      // with another pending issue and neither depends on the other, they
      // would race on parallel branches and conflict at merge time. Enforce
      // the edge while the architect agent can still fix it.
      const allIssues = listIssues(layout(ctx.repoRoot ?? ctx.root));
      const changedIssues = [...new Set(unique.map((file) => matchChangedIssue(allIssues, file)).filter((issue) => issue !== undefined))];
      // Quality backstop: the issue:create handler rejects placeholders, but
      // issues can also arrive via other paths (CLI, self-scope). A blank,
      // untitled, file-less, or gate-less feature/bug must fail here while
      // the architect agent can still fix it — not surface as done work.
      const quality: string[] = [];
      for (const changed of changedIssues) {
        if (changed.slug === "untitled") {
          quality.push(`${changed.rel}: slug is "untitled" — derive it from the behavior change`);
          continue;
        }
        // Ideas are research directions. A files: footprint or a build gate
        // on one makes the next architect run look like an engineer, and it
        // drags the pending feature graph into unsatisfiable overlaps.
        if (changed.kind === "ideas") {
          if (changed.files.length > 0) {
            quality.push(
              `${changed.rel}: ideas carry no files: — name the exact paths on the features/bugs this idea produces`,
            );
          }
          const badIdeaGates = gateErrors("ideas", [...changed.acceptance, ...changed.verify]);
          for (const why of badIdeaGates) quality.push(`${changed.rel}: ${why}`);
          continue;
        }
        // Only features/bugs carry the prompt/files/acceptance bar. References
        // are verified by their own gate.
        if (changed.kind !== "features" && changed.kind !== "bugs") {
          continue;
        }
        const promptLen = changed.prompt.trim().length;
        if (promptLen < 200) {
          quality.push(
            `${changed.rel}: prompt is ${promptLen} chars, need at least 200 ` +
              `(observable change, current state with file:line anchors, verification)`,
          );
        }
        const badGates = gateErrors(changed.kind, [...changed.acceptance, ...changed.verify]);
        for (const why of badGates) quality.push(`${changed.rel}: ${why}`);
        if (changed.files.length === 0) {
          quality.push(`${changed.rel}: missing files: — investigate and name the exact paths or globs`);
        }
        if (changed.acceptance.length === 0 && changed.verify.length === 0) {
          quality.push(`${changed.rel}: missing acceptance: — name the gate that proves it (e.g. script:build)`);
        }
        if (changed.keywords.length === 0) {
          quality.push(
            `${changed.rel}: missing keywords: — name the exact symbols, UI strings, or commands the engineer should search for`,
          );
        }
      }
      // A `depends:` cycle is a permanent dispatch deadlock: no member can
      // ever be ready. Catch it here — where the architect can still remove
      // one edge — instead of leaving the orchestrator silently stuck.
      const touched = new Set(changedIssues.map((issue) => issue.slug));
      const cycles = cyclicDepends(allIssues).filter((slug) => touched.has(slug));
      if (cycles.length > 0) {
        return {
          text: `issue-curation:verify failed — depends cycle among ${cycles.join(", ")}; remove one edge in each cycle so the orchestrator can dispatch them`,
          isError: true,
        };
      }
      const pending = allIssues.filter((issue) => issue.kind !== "ideas" && issue.status !== "done");
      const violations: string[] = [];
      for (const left of changedIssues) {
        // Footprints belong to implementation issues. Ideas carry no files;
        // ignoring them here also keeps a migration from re-triggering the
        // overlap rule on a research artifact.
        if (left.kind !== "features" && left.kind !== "bugs") continue;
        for (const right of pending) {
          if (left.slug === right.slug) continue;
          const overlap = overlapFootprints(left.files, right.files);
          if (overlap.length === 0) continue;
          if (left.depends.includes(right.slug) || right.depends.includes(left.slug)) continue;
          const nextDepends = [...new Set([...left.depends, right.slug])].join(",");
          violations.push(
            `${left.slug} and ${right.slug} both touch ${overlap.join(", ")} — ` +
              `set the edge with issue:update {slug:"${left.slug}", depends:"${nextDepends}"} ` +
              `(or put ${left.slug} on ${right.slug} if that is the real order)`,
          );
        }
      }
      if (quality.length > 0) {
        return {
          text: `issue-curation:verify failed — placeholder or under-scoped issues (fix with issue:update or rewrite, never raw-write):\n${[...new Set(quality)].join("\n")}`,
          isError: true,
        };
      }
      if (violations.length > 0) {
        return {
          text: `issue-curation:verify failed — overlapping file footprints need a depends edge:\n${[...new Set(violations)].join("\n")}`,
          isError: true,
        };
      }

      return { text: `issue-curation:verify passed — ${unique.length} file(s) changed:\n${unique.join("\n")}`, isError: false };
    } catch (error) {
      return {
        text: `issue-curation:verify error: ${(error as Error).message}`,
        isError: true,
      };
    }
  },
};
