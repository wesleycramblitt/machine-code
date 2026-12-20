/**
 * machine_code — the core tools.
 *
 * Read, write, edit, map, glob, grep, command, context, ask, artifact, skill,
 * todo, finish. Everything else is a named typed command dispatched through
 * `command`.
 * Tools never get a shell.
 */
import { Type, type Static } from "typebox";
import type { AgentTool, AgentToolResult } from "@earendil-works/pi-agent-core";
import { runDataTool } from "./run-data.js";
import { webFetchTool } from "./web-fetch.js";
import { appendFileSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, sep } from "node:path";
import { runProc } from "../proc.js";
import { SEARCH_CAP_BYTES, ToolError, assertRegularFile, capText, excludeGlobs, expandGlobBraces, globToRegExp, isBinaryFile, isIssuesPath, isSecretPath, issuesWriteError, missingFileHint, numberLinesCapped, resolveToolPath, resolveWithin, toRelative } from "./safety.js";
import {
  buildRepoMap,
  extractSymbols,
  findSymbols,
  outlineFile,
  renderOutline,
  renderRepoMap,
  symbolRange,
  nestedDefinitionRange,
  rangeAround,
} from "../map/deterministic.js";
import { describeCommand, runCommand, type CommandRunResult } from "../commands/registry.js";
import { ISSUE_WRITE_COMMANDS } from "../agents/config.js";
import { documentSections, sectionTitle } from "../map/sections.js";
import { askTool, type AskContext } from "./ask.js";
import { skillTool, type SkillToolContext } from "./skill.js";
import { contextTool } from "./context.js";
import { inspectTool } from "./inspect.js";
import { getExternalMounts, mountPathFor, parseMountPath } from "../external/env.js";
import { finishTool, FinishParams, type FinishContext } from "./finish.js";
import { renderModuleGraph } from "../map/modules.js";
import { languageForPath, serverForLanguage } from "../lsp/servers.js";
import type { RunStateStore } from "../context/state.js";

export interface ToolContext {
  /** Worktree root every path is bound to. */
  root: string;
  /** Main checkout root for durable issue updates. */
  repoRoot?: string;
  /** Repo-relative issue file attached to this run. */
  issuePath?: string;
  /** Finish callback: the tool-shaped end of a run. */
  finish?: FinishContext["onFinish"];
  /** Loaded commands (core + profiles). */
  commands: ReadonlyMap<string, import("../commands/registry.js").CommandSpec>;
  /** Tools available to this run, for role-aware errors. */
  tools?: readonly string[];
  /** Whole-file byte cap for inspect reads; over it the tool serves the
   * outline with a redirect instead. Unset means uncapped. The loop sets
   * this per turn from the budget pool. */
  maxWholeFileChars?: number;
  /** When provided, the `ask` tool is live (suspends the run for input). */
  ask?: AskContext;
  /** When provided, the `skill` tool is live (on-demand skill bodies). */
  skills?: SkillToolContext;
  /** Run state for the `context` tool. */
  state?: RunStateStore;
  /** Drop retained evidence by handle; returns how many were removed. */
  forgetEvidence?: (handles: readonly string[]) => number;
  /** When present, spawned commands/processes are recorded by the supervisor. */
  processes?: import("../processes/supervisor.js").ProcessSupervisor;
  /** False for read-only roles; blocks non-readonly typed commands. */
  allowMutations?: boolean;
  /** Agent capabilities, for capability-scoped command access (e.g. reference writes). */
  capabilities?: readonly string[];
  /** Paths (relative to root) that this agent is allowed to write/edit.
   *  Empty or undefined means all paths are allowed. */
  allowedPaths?: readonly string[];
  /** Directory where named code blocks from the assistant response are stored. */
  namedBlocksDir?: string;
  /** Run directory for run-scoped tracking (e.g. changed-issue log). */
  runDir?: string;
  /** Script names allowed for this run only (composer "Allow once"). */
  scriptAllow?: readonly string[];
  /** Run recorder, for commands that surface a question to the human. */
  recorder?: import("../state/runs.js").RunRecorder;
  /** Checkpoint pending run state before waiting on a human answer. */
  suspend?: () => void;
  /** False when this run has no human channel (autonomous: no ask tool). */
  canAsk?: boolean;
  /** Plan-mode gate: returns a block message until the plan is approved. */
  planGate?: () => string | null;
}

/** Path resolution for read tools: sudo can reach absolute paths outside the
 * run root, other roles stay inside the worktree. */
function resolveFor(ctx: ToolContext, callerPath: string): string {
  return resolveToolPath(ctx.root, callerPath, ctx.capabilities);
}

function ok(text: string): AgentToolResult<undefined> {
  return { content: [{ type: "text", text }], details: undefined };
}

function fail(text: string): AgentToolResult<undefined> {
  return { content: [{ type: "text", text }], details: undefined, isError: true };
}

function sanitizeBlockName(name: string): string {
  return name.replace(/[^a-zA-Z0-9_-]/g, "_");
}

/**
 * Loud failure when a referenced named block was not extracted this turn.
 * The old silent fallthrough produced a generic "edit needs ..." error that
 * never named the block, so the model retried the same fence. Name the
 * block, list what was extracted, and state the fence syntax
 * so the retry fixes the actual problem.
 */
function missingBlockError(blocksDir: string | undefined, name: string): string {
  let found: string[] = [];
  if (blocksDir) {
    try {
      found = readdirSync(blocksDir);
    } catch {
      found = [];
    }
  }
  const have =
    found.length > 0
      ? ` Extracted blocks this turn: ${found.join(", ")}.`
      : " No blocks were extracted this turn.";
  return (
    `named block "${name}" was not found.${have} ` +
    `The fence must open with \`\`\`${name} alone on the line and close with \`\`\` alone ` +
    `— no language id, no extra words. Fix the fences and retry.`
  );
}

/**
 * Resolve content from the highest-priority source: named_block > plain.
 * A named block that missed extraction falls through to the other sources;
 * when nothing resolves, the caller fails loud with the block name.
 */
function resolveContent(
  content: string | undefined | null,
  contentNamedBlock: string | undefined | null,
  blocksDir: string | undefined,
): { text: string | undefined; missingBlock?: string } {
  if (contentNamedBlock && blocksDir) {
    try {
      return { text: readFileSync(join(blocksDir, sanitizeBlockName(contentNamedBlock)), "utf8") };
    } catch {
      // Fall through to plain; the caller reports the miss when empty.
    }
  }
  if (content !== undefined && content !== null) {
    return { text: content };
  }
  return {
    text: undefined,
    ...(contentNamedBlock ? { missingBlock: contentNamedBlock } : {}),
  };
}

/* ------------------------------------------------------------------- write */

const WriteParams = Type.Object({
  path: Type.String({ description: "File path, relative to the worktree root." }),
  content: Type.Optional(Type.String({ description: "Content to write (or append). Omit when using content_named_block. Keep each call under ~24KB; use append for the rest of a large file." })),
  content_named_block: Type.Optional(Type.String({ description: "Name of a fenced code block in the assistant response. The harness extracts it and reads from a scratch file. Use when the content needs escaping (backslashes, quotes, $). Overrides content." })),
  append: Type.Optional(Type.Boolean({ description: "Append to the file instead of replacing it. Use after a first write to finish a file too large for one response." })),
});

/** A path literally named "null" is a serialization artifact, never a real
 * target — and unlike read/edit, write would create the junk file. Drop it
 * so schema validation names the missing path instead. */
function cleanWritePath(args: unknown): unknown {
  if (!args || typeof args !== "object" || Array.isArray(args)) return args;
  const out = { ...(args as Record<string, unknown>) };
  if (typeof out.path === "string" && (out.path.trim() === "null" || out.path.trim() === "undefined")) {
    delete out.path;
    return out;
  }
  return args;
}

export function writeTool(ctx: ToolContext): AgentTool<typeof WriteParams> {
  return {
    name: "write",
    label: "write",
    description:
      "Write or append a file inside the worktree, creating parent directories. " +
      "For a large file, write the first chunk, then call write again with append=true for each remaining chunk; " +
      "keep every call well inside the response budget so a long file never truncates the turn.",
    parameters: WriteParams,
    prepareArguments: (args) => cleanWritePath(args) as Static<typeof WriteParams>,
    async execute(_id, params: Static<typeof WriteParams>) {
      try {
        const planBlocked = ctx.planGate?.();
        if (planBlocked) return fail(planBlocked);
        // If the agent config declares allowed paths, restrict writes to those.
        if (ctx.allowedPaths && ctx.allowedPaths.length > 0) {
          const p = params.path.replace(/\\/g, "/").replace(/^\.\//, "");
          const match = ctx.allowedPaths.some(
            (allowed) => p === allowed || p.startsWith(allowed.endsWith("/") ? allowed : allowed + "/"),
          );
          if (!match) {
            return fail(
              `write is restricted to: ${ctx.allowedPaths.join(", ")} for this role; got: ${params.path}`,
            );
          }
        }
        const abs = resolveWithin(ctx.root, params.path);
        const writeRel = toRelative(ctx.root, abs).replace(/\\/g, "/");
        if (writeRel === ".machine_code/issues" || writeRel.startsWith(".machine_code/issues/")) {
          return fail(`raw write to .machine_code/issues/ is forbidden; use issue:create or issue:update (issue:delete is human-only)`);
        }
        if (isSecretPath(toRelative(ctx.root, abs))) {
          return fail(`refusing to write a secret file: ${params.path}`);
        }
        if (isIssuesPath(toRelative(ctx.root, abs))) {
          return fail(issuesWriteError(params.path));
        }
        mkdirSync(dirname(abs), { recursive: true });
        const resolved = resolveContent(params.content, params.content_named_block, ctx.namedBlocksDir);
        if (resolved.text === undefined) {
          return fail(
            resolved.missingBlock
              ? missingBlockError(ctx.namedBlocksDir, resolved.missingBlock)
              : "write needs content or content_named_block",
          );
        }
        const content = resolved.text;
        if (params.append === true) {
          appendFileSync(abs, content, "utf8");
          return ok(`appended ${params.path} (${Buffer.byteLength(content, "utf8")} bytes)`);
        }
        writeFileSync(abs, content, "utf8");
        return ok(`wrote ${params.path} (${Buffer.byteLength(content, "utf8")} bytes)`);
      } catch (error) {
        return fail(error instanceof Error ? error.message : String(error));
      }
    },
  };
}

/* -------------------------------------------------------------------- edit */

/** Check whether a hunk or spec has at least one content source for a prefix (old/new).
 * Weak models fill every field with the string "null"; those spellings are
 * never real content. */
function hasContentSource(obj: Record<string, unknown>, prefix: "old" | "new"): boolean {
  const usable = (value: unknown): boolean =>
    typeof value === "string" && value.trim() !== "" && value.trim() !== "null" && value.trim() !== "undefined";
  return usable(obj[`${prefix}String`]) || usable(obj[`${prefix}String_named_block`]);
}

/**
 * Weak models fill every field: a multi-hunk call arrives with top-level
 * `oldString: ""` / `newString: ""` alongside a real `edits` array, which
 * the tool rejects as mixed forms. Empty strings are never a real anchor
 * (exact match needs text) and never a real path, so drop them before
 * schema validation. A real oldString with an empty newString is a
 * legitimate deletion and is kept.
 */
function cleanEditArgs(args: unknown): unknown {
  if (!args || typeof args !== "object" || Array.isArray(args)) return args;
  const out = { ...(args as Record<string, unknown>) };
  let changed = false;
  const isNullish = (value: unknown): boolean =>
    typeof value === "string" && (value.trim() === "" || value.trim() === "null" || value.trim() === "undefined");
  if (isNullish(out.path)) {
    delete out.path;
    changed = true;
  }
  changed = cleanEditFields(out, isNullish) || changed;
  if (Array.isArray(out.files)) {
    for (const entry of out.files) {
      if (entry && typeof entry === "object" && !Array.isArray(entry)) {
        changed = cleanEditFields(entry as Record<string, unknown>, isNullish) || changed;
      }
    }
  }
  return changed ? out : args;
}

/** Shared hunk/anchor cleaning for one edit form (top-level or one files[] entry). */
function cleanEditFields(out: Record<string, unknown>, isNullish: (value: unknown) => boolean): boolean {
  let changed = false;
  if (isNullish(out.symbol)) {
    delete out.symbol;
    changed = true;
  }
  if (isNullish(out.section)) {
    delete out.section;
    changed = true;
  }
  if (isNullish(out.oldString)) {
    delete out.oldString;
    changed = true;
  }
  // Weak models fill every _named_block field with the string "null";
  // strip those spellings before resolution priority (named_block > plain)
  // can treat a missing block as a real source.
  for (const field of ["oldString_named_block", "newString_named_block"]) {
    if (typeof out[field] === "string" && isNullish(out[field])) {
      delete out[field];
      changed = true;
    }
  }
  // An empty replacement is only meaningful against a real anchor. A bare
  // symbol/section with no oldString replaces the whole scoped block, so an
  // empty newString there is a legitimate delete-scope, not junk to drop.
  if (
    typeof out.newString === "string" &&
    out.newString.trim() === "" &&
    out.oldString === undefined &&
    out.symbol == null &&
    out.section == null
  ) {
    delete out.newString;
    changed = true;
  } else if (typeof out.newString === "string" && (out.newString.trim() === "null" || out.newString.trim() === "undefined")) {
    delete out.newString;
    changed = true;
  }
  if (Array.isArray(out.edits)) {
    // A hunk is valid if it has at least one oldString source (plain or named block)
    // and at least one newString source.
    const kept = out.edits.filter(
      (hunk): hunk is Record<string, unknown> =>
        !!hunk &&
        typeof hunk === "object" &&
        hasContentSource(hunk as Record<string, unknown>, "old") &&
        hasContentSource(hunk as Record<string, unknown>, "new"),
    );
    if (kept.length !== out.edits.length) {
      if (kept.length > 0) out.edits = kept;
      else delete out.edits;
      changed = true;
    }
  }
  return changed;
}

const FileEditEntry = Type.Object({
  path: Type.Optional(Type.String({ description: "File path, relative to the worktree root." })),
  oldString: Type.Optional(Type.String({ description: "Exact text to find (single-hunk form). Omit when using oldString_named_block." })),
  oldString_named_block: Type.Optional(Type.String({ description: "oldString from a named code block. Overrides oldString." })),
  newString: Type.Optional(Type.String({ description: "Replacement text, or whole-block replacement with symbol/section and no oldString. Omit when using newString_named_block." })),
  newString_named_block: Type.Optional(Type.String({ description: "newString from a named code block. Overrides newString." })),
  edits: Type.Optional(
    Type.Array(
      Type.Object({
        oldString: Type.Optional(Type.String({ description: "Exact text to find. Omit when using oldString_named_block." })),
        oldString_named_block: Type.Optional(Type.String({ description: "oldString from a named code block. Overrides oldString." })),
        newString: Type.Optional(Type.String({ description: "Replacement text. Omit when using newString_named_block." })),
        newString_named_block: Type.Optional(Type.String({ description: "newString from a named code block. Overrides newString." })),
        replaceAll: Type.Optional(Type.Boolean({ description: "Replace every occurrence in the scope." })),
      }),
      { description: "Several exact-match hunks applied atomically to this file." },
    ),
  ),
  symbol: Type.Optional(Type.String({ description: "Limit the edit to one top-level symbol." })),
  section: Type.Optional(Type.String({ description: "Limit the edit to one comment or Markdown section." })),
  replaceAll: Type.Optional(Type.Boolean({ description: "Replace every occurrence in the scope (single-hunk form)." })),
});

const EditParams = Type.Object({  path: Type.Optional(Type.String({ description: "File path, relative to the worktree root (single-file form; omit when using files[])." })),
  oldString: Type.Optional(Type.String({ description: "Exact text to find (single-hunk form). Omit when using oldString_named_block." })),
  oldString_named_block: Type.Optional(Type.String({ description: "oldString from a named code block. Overrides oldString." })),
  newString: Type.Optional(Type.String({ description: "Replacement text (single-hunk form). Omit when using newString_named_block." })),
  newString_named_block: Type.Optional(Type.String({ description: "newString from a named code block. Overrides newString." })),
  edits: Type.Optional(
    Type.Array(
      Type.Object({
        oldString: Type.Optional(Type.String({ description: "Exact text to find. Omit when using oldString_named_block." })),
        oldString_named_block: Type.Optional(Type.String({ description: "oldString from a named code block. Overrides oldString." })),
        newString: Type.Optional(Type.String({ description: "Replacement text. Omit when using newString_named_block." })),
        newString_named_block: Type.Optional(Type.String({ description: "newString from a named code block. Overrides newString." })),
        replaceAll: Type.Optional(Type.Boolean({ description: "Replace every occurrence in the scope." })),
      }),
      { description: "Several exact-match hunks applied atomically to one file." },
    ),
  ),
  symbol: Type.Optional(Type.String({ description: "Limit the edit to one top-level symbol. With newString and no oldString, replaces the whole symbol block — no anchor needed." })),
  section: Type.Optional(Type.String({ description: "Limit the edit to one comment or Markdown section. With newString and no oldString, replaces the whole section — no anchor needed." })),
  replaceAll: Type.Optional(
    Type.Boolean({ description: "Replace every occurrence in the scope (single-hunk form)." }),
  ),
  files: Type.Optional(
    Type.Array(FileEditEntry, {
      description:
        "Edits across several files, applied atomically: one entry per file, multiple hunks in that entry's edits[]. Every file validates first, then all write. Prefer this for cross-file changes — one call instead of one per file. When files[] and single-file fields are both present, files[] wins.",
    }),
  ),
});

type FileEditEntryValue = Static<typeof FileEditEntry>;

/**
 * One `files[]` entry per path is the contract. Models sometimes send one
 * entry per hunk; planning each entry independently makes the last write
 * clobber every earlier hunk for that path. Merge plain hunks so the result
 * is still atomic. A duplicate path that uses symbol/section whole-block
 * replacement is rejected: its ordering cannot be inferred safely.
 */
function mergeDuplicateFileEntries(
  entries: readonly FileEditEntryValue[],
): FileEditEntryValue[] | { error: string } {
  const byPath = new Map<string, FileEditEntryValue>();
  for (const entry of entries) {
    const path = entry.path ?? "";
    const existing = byPath.get(path);
    if (!existing) {
      byPath.set(path, { ...entry });
      continue;
    }
    if (entry.symbol || entry.section || existing.symbol || existing.section) {
      return {
        error: `files[] has more than one entry for ${path || "(no path)"}; ` +
          "combine them into one entry and put every hunk in edits[] " +
          "(symbol/section whole-block forms cannot be merged)",
      };
    }
    const mergeHunk = (e: FileEditEntryValue): Array<Record<string, unknown>> => {
      if (hasContentSource(e as unknown as Record<string, unknown>, "old") && hasContentSource(e as unknown as Record<string, unknown>, "new")) {
        return [{
          oldString: e.oldString,
          oldString_named_block: e.oldString_named_block,
          newString: e.newString,
          newString_named_block: e.newString_named_block,
          replaceAll: e.replaceAll,
        }];
      }
      return [];
    };
    const hunks = [
      ...(existing.edits ?? []),
      ...mergeHunk(existing),
      ...(entry.edits ?? []),
      ...mergeHunk(entry),
    ];
    byPath.set(path, { path, edits: hunks as FileEditEntryValue["edits"] });
  }
  return [...byPath.values()];
}

/** Whitespace-collapsed view plus a map back to original offsets. Models copy
 * read output with different indentation, so an exact miss can still be a
 * correct edit. Mirrors the fallback the other CLI harnesses use. */
function collapseWhitespace(text: string): { text: string; map: number[] } {
  let out = "";
  const map: number[] = [];
  let space = false;
  let spaceAt = 0;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index]!;
    if (/\s/.test(char)) {
      if (out.length > 0) {
        space = true;
        spaceAt = index;
      }
      continue;
    }
    if (space) {
      out += " ";
      map.push(spaceAt);
      space = false;
    }
    out += char;
    map.push(index);
  }
  return { text: out, map };
}

/** Remove `1: `-style line-number prefixes a model copied from read output. */
function stripLineNumbers(text: string): string {
  if (!/(?:^|\n)\s*\d+:\s?/.test(text)) return text;
  return text
    .split("\n")
    .map((line) => line.replace(/^\s*\d+:\s?/, ""))
    .join("\n");
}

function exactCount(text: string, needle: string): number {
  let count = 0;
  let at = text.indexOf(needle);
  while (at >= 0) {
    count += 1;
    at = text.indexOf(needle, at + 1);
  }
  return count;
}

function findCollapsed(
  text: string,
  needle: string,
): { start: number; end: number; count: number } | null {
  const hay = collapseWhitespace(text);
  const pin = collapseWhitespace(needle);
  if (!pin.text) return null;
  let count = 0;
  let first = -1;
  let at = hay.text.indexOf(pin.text);
  while (at >= 0) {
    count += 1;
    if (first < 0) first = at;
    at = hay.text.indexOf(pin.text, at + 1);
  }
  if (first < 0) return null;
  const start = hay.map[first]!;
  const end = hay.map[first + pin.text.length - 1]! + 1;
  return { start, end, count };
}

/** One validated change: what was there, what replaced it, where it landed. */
interface FileChange {
  oldText: string;
  newText: string;
  /** 1-based start line of the new block in the final file. */
  atLine?: number;
  /** Identical occurrences changed by one replaceAll. */
  occurrences?: number;
}

/** Files at or under this many lines come back whole: a full numbered file
 * is cheaper than any re-read round trip and ends all doubt. */
const EDIT_FULL_FILE_LINES = 80;
/** Per-side cap inside -/+ blocks; the model re-reads only what it edits. */
const EDIT_CHANGE_LINES = 15;

function capChangeLines(lines: string[]): { shown: string[]; omitted: number } {
  if (lines.length <= EDIT_CHANGE_LINES) return { shown: lines, omitted: 0 };
  const head = Math.ceil(EDIT_CHANGE_LINES / 2);
  const tail = EDIT_CHANGE_LINES - head;
  return { shown: [...lines.slice(0, head), ...lines.slice(lines.length - tail)], omitted: lines.length - EDIT_CHANGE_LINES };
}

/**
 * Self-verifying edit output: the whole numbered file when small, otherwise
 * -/+ blocks with new-file line ranges. A diff answers "did my edit land"
 * completely and compactly; a full file replays the replay disease inside
 * the result, so only small files get one.
 */
function renderEditResult(path: string, next: string, changes: FileChange[], capBytes = 3000): string {
  const lines = next.split("\n");
  if (lines.length <= EDIT_FULL_FILE_LINES) {
    return `Full file ${path} (${lines.length} lines):\n${numberLinesCapped(lines, 1, lines.length, capBytes).text}`;
  }
  const parts: string[] = [];
  let used = 0;
  let from = 0;
  for (const change of changes) {
    if (used >= capBytes) break;
    // The planner locates insertions; fall back to a search only if the
    // location is missing.
    let startLine = change.atLine;
    if (startLine === undefined && change.newText) {
      const at = next.indexOf(change.newText, from);
      if (at < 0) continue;
      from = at + change.newText.length;
      startLine = next.slice(0, at).split("\n").length;
    }
    const oldLines = change.oldText.split("\n");
    const newLines = change.newText ? change.newText.split("\n") : [];
    const oldCapped = capChangeLines(oldLines);
    const newCapped = capChangeLines(newLines);
    const range =
      startLine !== undefined ? `:${startLine}-${startLine + Math.max(0, newLines.length - 1)}` : "";
    const multi =
      change.occurrences && change.occurrences > 1
        ? ` (${change.occurrences} identical occurrences; first shown)`
        : "";
    const block: string[] = [`${path}${range}${multi}`];
    for (const line of oldCapped.shown) block.push(`- ${line}`);
    if (oldCapped.omitted > 0) block.push(`- …[${oldCapped.omitted} more removed lines]`);
    for (const line of newCapped.shown) block.push(`+ ${line}`);
    if (newCapped.omitted > 0) block.push(`+ …[${newCapped.omitted} more added lines]`);
    if (block.length <= 1) continue;
    const text = block.join("\n");
    used += text.length;
    parts.push(text);
  }
  return parts.join("\n");
}

/**
 * Innermost top-level symbol fully containing [reqStart, reqEnd], with
 * deterministic end lines (next symbol minus one, blank-trimmed). Null when
 * the request spans symbols, sits outside them, or already covers the whole
 * block — expansion must add value, not bytes.
 */
function enclosingSymbol(
  path: string,
  raw: string,
  lines: readonly string[],
  reqStart: number,
  reqEnd: number,
): { name: string; kind: string; start: number; end: number } | null {
  const found = extractSymbols(path, raw);
  for (const [index, symbol] of found.entries()) {
    const nextLine = found[index + 1]?.line ?? lines.length + 1;
    let end = nextLine - 1;
    while (end > symbol.line && (lines[end - 1] ?? "").trim() === "") end -= 1;
    end = Math.max(symbol.line, end);
    if (symbol.line <= reqStart && end >= reqEnd && end - symbol.line + 1 > reqEnd - reqStart + 1) {
      return { name: symbol.name, kind: symbol.kind, start: symbol.line, end };
    }
  }
  return null;
}

/** A numbered window around the closest line, so a miss re-anchors in place. */
function nearestRegionText(
  lines: readonly string[],
  needle: string,
  scopeStart: number,
  scopeEnd: number,
): string {
  const first = needle
    .split("\n")
    .map((line) => line.trim())
    .find((line) => line.length > 0) ?? "";
  const start = Math.max(1, scopeStart);
  const end = Math.min(lines.length, scopeEnd);
  let hit = -1;
  if (first) {
    for (let index = start - 1; index < end; index += 1) {
      if (lines[index]!.includes(first)) {
        hit = index;
        break;
      }
    }
  }
  const center = hit >= 0 ? hit : start - 1;
  const from = Math.max(start, center - 15);
  const to = Math.min(end, from + 40);
  return numberLinesCapped(lines, from, to - from + 1, 4_000).text;
}

/** One file's edit request, single-file form or one files[] entry. */
interface FileEditSpec {
  path: string;
  oldString?: string | null;
  oldString_named_block?: string | null;
  newString?: string | null;
  newString_named_block?: string | null;
  edits?: Array<{ oldString?: string | null; oldString_named_block?: string | null; newString?: string | null; newString_named_block?: string | null; replaceAll?: boolean | null }> | null;
  symbol?: string | null;
  section?: string | null;
  replaceAll?: boolean | null;
}

/** A validated file edit: bytes ready to write plus self-verifying output. */
interface PlannedFileEdit {
  abs: string;
  rel: string;
  next: string;
  changes: FileChange[];
  summary: string;
}

/**
 * Validate one file's edit against current disk bytes and compute the new
 * bytes without writing. Throws on path escapes (caught as failures by the
 * caller); returns { error } for every anchor/scope validation failure so a
 * multi-file call can report all failures before writing anything.
 */
async function planSingleFileEdit(root: string, spec: FileEditSpec, namedBlocksDir?: string): Promise<PlannedFileEdit | { error: string }> {
  const pathText = typeof spec.path === "string" ? spec.path.trim() : "";
  if (pathText === "" || pathText.toLowerCase() === "null" || pathText.toLowerCase() === "undefined") {
    return { error: "edit needs a file path (single-file path, or path in each files[] entry)" };
  }
  // A single-hunk call and an edits array are the same operation, not
  // alternatives: apply the single hunk first, then the array, in one
  // atomic pass. Weak models hedge by filling both forms.
  // Resolve content from the highest-priority source per field:
  // named_block > plain.
  const missing = new Set<string>();
  const readBlock = (name: string | undefined | null): string | undefined => {
    if (!name || !namedBlocksDir) return undefined;
    const file = join(namedBlocksDir, sanitizeBlockName(name));
    try {
      return readFileSync(file, "utf8");
    } catch {
      missing.add(name);
      return undefined;
    }
  };
  const resolvedOldString = readBlock(spec.oldString_named_block) ?? spec.oldString;
  const resolvedNewString = readBlock(spec.newString_named_block) ?? spec.newString;
  const resolvedEdits = (spec.edits ?? []).map((hunk) => {
    const oldStr = readBlock(hunk.oldString_named_block) ?? hunk.oldString ?? "";
    const newStr = readBlock(hunk.newString_named_block) ?? hunk.newString ?? "";
    return { ...hunk, oldString: oldStr, newString: newStr };
  });
  const singleOld =
    typeof resolvedOldString === "string" && resolvedOldString.trim() !== "" ? resolvedOldString : undefined;
  const single: Array<{ oldString: string; newString: string; replaceAll?: boolean | null }> =
    singleOld !== undefined && typeof resolvedNewString === "string"
      ? [{ oldString: singleOld, newString: resolvedNewString, replaceAll: spec.replaceAll }]
      : [];
  const edits = [
    ...single,
    ...(resolvedEdits.length > 0
      ? resolvedEdits.filter((hunk) => typeof hunk.oldString === "string" && hunk.oldString.trim() !== "")
      : []),
  ];
  // A bare symbol/section with no oldString is whole-block replacement
  // (anchor-free). The content comes from resolvedNewString which handles
  // named_block and plain newString. Everything else needs at least
  // one hunk.
  const wholeScope =
    edits.length === 0 && typeof resolvedNewString === "string" && (spec.symbol || spec.section)
      ? resolvedNewString
      : undefined;
  // A named block that missed extraction must fail loud: the silent
  // fallthrough used to produce a generic "edit needs ..." error that never
  // named the block, so the model retried the same fence. A named source
  // with a plain/b64 fallback still resolves normally — only a block with
  // no other source behind it errors.
  const blockStranded = (nb: string | undefined | null, plain: string | undefined | null): boolean =>
    !!nb && missing.has(nb) && !(typeof plain === "string" && plain.trim() !== "");
  const stranded =
    blockStranded(spec.oldString_named_block, spec.oldString) ||
    blockStranded(spec.newString_named_block, spec.newString) ||
    (spec.edits ?? []).some(
      (hunk) =>
        blockStranded(hunk.oldString_named_block, hunk.oldString) ||
        blockStranded(hunk.newString_named_block, hunk.newString),
    );
  if (stranded) {
    const name =
      [spec.oldString_named_block, spec.newString_named_block, ...(spec.edits ?? []).flatMap((hunk) => [hunk.oldString_named_block, hunk.newString_named_block])].find(
        (nb) => nb && missing.has(nb),
      ) ?? [...missing][0]!;
    return { error: missingBlockError(namedBlocksDir, name) };
  }
  if (edits.length === 0 && wholeScope === undefined) {
    const scopeHint =
      spec.symbol || spec.section
        ? ` You passed ${spec.symbol ? `symbol "${spec.symbol}"` : `section "${spec.section}"`} but no newString to replace it with; add newString (use "" to delete the block) or drop the scope and send an exact-text hunk.`
        : " You supplied neither oldString/newString nor edits[] hunks; a symbol/section alone is not enough without newString.";
    const dataFile = /\.(json|jsonc|jsonl|yaml|yml|toml|csv|tsv|xml|ini|env)$/i.test(spec.path);
    return {
      error:
        `edit has no content to apply in ${spec.path}.${scopeHint}` +
        " Send one of: (1) {oldString: '<exact text>', newString: '<replacement>'}, " +
        "(2) edits: [{oldString, newString}, ...], or (3) {symbol|section, newString} for code/Markdown only. " +
        (dataFile
          ? "This is a data file with no symbol index — copy the exact text from a read; do not retry with symbol/section. "
          : "Copy oldString verbatim from a read, including indentation. ") +
        "Do not resend this call unchanged.",
    };
  }

  const abs = resolveWithin(root, spec.path);
  assertRegularFile(abs);
  if (isSecretPath(toRelative(root, abs))) {
    return { error: `refusing to edit a secret file: ${spec.path}` };
  }
  if (isIssuesPath(toRelative(root, abs))) {
    return { error: issuesWriteError(spec.path) };
  }
  const raw = readFileSync(abs, "utf8");
  const lines = raw.split("\n");
  const lineOffsets = [0];
  for (let index = 0; index < lines.length; index += 1) {
    lineOffsets.push(lineOffsets[index]! + lines[index]!.length + 1);
  }

  let startChar = 0;
  let endChar = raw.length;
  let scopeLabel = "";
  let scopeStart = 1;
  let scopeEnd = lines.length;
  if (spec.symbol) {
    const file = await outlineFile(root, spec.path);
    const range =
      (file ? symbolRange(file, spec.symbol) : null) ?? nestedDefinitionRange(lines, spec.symbol);
    if (!range) {
      // Exact-only misses burn a turn. Auto-resolve an unambiguous
      // case-insensitive match; otherwise name the closest candidates.
      const names = file?.symbols.map((symbol) => symbol.name) ?? [];
      const folded = names.filter((name) => name.toLowerCase() === spec.symbol!.toLowerCase());
      if (folded.length === 1) {
        return planSingleFileEdit(root, { ...spec, symbol: folded[0]! });
      }
      const { suggestCommand } = await import("../commands/registry.js");
      const hint = suggestCommand(spec.symbol, names);
      const available = names.length > 0 ? ` Available: ${names.slice(0, 12).join(", ")}${names.length > 12 ? ", …" : ""}` : "";
      const dataFile = /\.(json|jsonc|jsonl|yaml|yml|toml|csv|tsv|xml|ini|env)$/i.test(spec.path);
      return {
        error:
          `no symbol "${spec.symbol}" in ${spec.path}.` +
          (hint ? ` Did you mean ${hint}?` : "") +
          available +
          (dataFile
            ? " This is a data file with no symbol index — use oldString/newString with exact text copied from a read, or edits[] hunks. Do not retry with another symbol."
            : " If the name is not indexed, use an exact-text hunk or read the file to pick a real symbol name. Do not resend this call unchanged."),
      };
    }
    startChar = lineOffsets[range.start - 1] ?? 0;
    endChar = Math.min(raw.length, lineOffsets[range.end] ?? raw.length);
    scopeLabel = `symbol ${spec.symbol}`;
    scopeStart = range.start;
    scopeEnd = Math.max(range.start, range.end);
  } else if (spec.section) {
    const headings = documentSections(raw, spec.path);
    const needle = spec.section.trim().toLowerCase();
    const index = headings.findIndex((heading) => {
      const title = sectionTitle(heading.text).toLowerCase();
      return title === needle || title.includes(needle) || heading.text.toLowerCase().includes(needle);
    });
    if (index < 0) return { error: `no section "${spec.section}" in ${spec.path}` };
    const heading = headings[index]!;
    const next = headings[index + 1];
    const startLine = heading.line;
    const endLine = next ? next.line - 1 : lines.length;
    startChar = lineOffsets[startLine - 1] ?? 0;
    endChar = Math.min(raw.length, lineOffsets[endLine] ?? raw.length);
    scopeLabel = `section ${sectionTitle(heading.text) || heading.text}`;
    scopeStart = startLine;
    scopeEnd = Math.max(startLine, endLine);
  }

  const scoped = raw.slice(startChar, endChar);
  // Whole-block replacement: no anchor, no drift. The scope came from
  // the current file, so a stale working copy cannot miss.
  if (wholeScope !== undefined) {
    const before = lines.slice(scopeStart - 1, scopeEnd).length;
    let replacement = wholeScope;
    if (scoped.endsWith("\n") && !replacement.endsWith("\n")) replacement += "\n";
    const next = raw.slice(0, startChar) + replacement + raw.slice(endChar);
    const after = replacement === "" ? 0 : replacement.split("\n").length - (replacement.endsWith("\n") ? 1 : 0);
    return {
      abs,
      rel: pathText,
      next,
      changes:
        replacement === ""
          ? [{ oldText: scoped, newText: "", atLine: scopeStart }]
          : [{ oldText: scoped, newText: replacement, atLine: scopeStart }],
      summary:
        wholeScope === ""
          ? `deleted ${scopeLabel} in ${spec.path} (${before} lines removed)`
          : `replaced ${scopeLabel} in ${spec.path} (${before} lines → ${after} lines)`,
    };
  }
  let working = scoped;
  let replacements = 0;
  const changes: FileChange[] = [];
  for (const edit of edits) {
    if (edit.oldString.length === 0) return { error: "oldString must not be empty" };
    if (edit.oldString === edit.newString) return { error: "oldString and newString must differ" };
    // Try the exact hunk, then the same hunk without copied line numbers.
    const stripped = stripLineNumbers(edit.oldString);
    const needles = stripped === edit.oldString ? [edit.oldString] : [edit.oldString, stripped];
    let applied = false;
    for (const needle of needles) {
      const count = exactCount(working, needle);
      if (count === 0) continue;
      if (!edit.replaceAll && count > 1) {
        return {
          error:
            `${count} matches in ${spec.path}${scopeLabel ? ` (${scopeLabel})` : ""}; ` +
            "add context to make the match unique or set replaceAll",
        };
      }
      working = edit.replaceAll
        ? working.split(needle).join(edit.newString)
        : working.replace(needle, edit.newString);
      replacements += count;
      changes.push({
        oldText: needle,
        newText: edit.newString,
        ...(edit.replaceAll && count > 1 ? { occurrences: count } : {}),
      });
      applied = true;
      break;
    }
    if (applied) continue;
    // Whitespace-insensitive fallback: the hunk is the same code with
    // different indentation or blank-line spacing.
    const fuzzy = findCollapsed(working, stripped);
    if (fuzzy) {
      // Ignoring whitespace can merge distinct hunks. Only apply when
      // exactly one region matches; otherwise make the model narrow it.
      if (fuzzy.count > 1) {
        return {
          error:
            `${fuzzy.count} matches in ${spec.path}${scopeLabel ? ` (${scopeLabel})` : ""} ` +
            "after ignoring whitespace; add context to make the match unique",
        };
      }
      const fuzzyOld = working.slice(fuzzy.start, fuzzy.end);
      working = working.slice(0, fuzzy.start) + edit.newString + working.slice(fuzzy.end);
      replacements += 1;
      changes.push({ oldText: fuzzyOld, newText: edit.newString });
      continue;
    }
    // Re-anchor every miss, scoped or not, with the closest current
    // text. The model usually has the right idea against stale bytes;
    // returning the fresh region costs one cheap call instead of a
    // blind re-read and a second failed edit. Point scoped misses at the
    // anchor-free form: it is the escape hatch from anchor drift.
    const miss = `no match in ${spec.path}${scopeLabel ? ` (${scopeLabel})` : ""}`;
    const page = nearestRegionText(lines, stripped, scopeStart, scopeEnd);
    const tip =
      spec.symbol || spec.section
        ? `\nTip: skip the anchor entirely — { symbol, newString } with no oldString replaces the whole block.`
        : "";
    return { error: `${miss}\nClosest current text:\n${page}${tip}` };
  }

  const next = raw.slice(0, startChar) + working + raw.slice(endChar);
  // Locate every insertion in the final file: results and the working set
  // point at exact lines instead of re-searching. Deletions anchor at their
  // pre-image line (close enough under a render margin).
  {
    let from = 0;
    for (const change of changes) {
      if (!change.newText) {
        const atOld = raw.indexOf(change.oldText);
        change.atLine = atOld < 0 ? scopeStart : raw.slice(0, atOld).split("\n").length;
        continue;
      }
      const at = next.indexOf(change.newText, from);
      if (at < 0) continue;
      from = at + change.newText.length;
      change.atLine = next.slice(0, at).split("\n").length;
    }
  }
  return {
    abs,
    rel: pathText,
    next,
    changes,
    summary:
      `edited ${spec.path} (${replacements} replacement${replacements === 1 ? "" : "s"})` +
      (scopeLabel ? ` in ${scopeLabel}` : ""),
  };
}

export function editTool(ctx: ToolContext): AgentTool<typeof EditParams> {
  return {
    name: "edit",
    label: "edit",
    description:
      "Replace text in files. Two forms per file: exact hunks (oldString/newString, batched in edits, scoped with symbol/section) or whole-block replacement (symbol/section + newString with no oldString rewrites the entire block — prefer this for function-scale changes: no anchor, no drift). " +
      "JSON and other data files have no symbol index: use exact-text hunks there, never symbol/section. Copy oldString verbatim from a read; an empty newString deletes the match. " +
      "Put edits to several files in files[]: one entry per file, with multiple hunks in that entry's edits[]; every file validates first, then all write atomically. " +
      "Results show the change as a -/+ diff (or the whole numbered file when small), so never re-read to confirm. " +
      "Without replaceAll each hunk must be unique in scope.",
    parameters: EditParams,
    prepareArguments: (args) => cleanEditArgs(args) as Static<typeof EditParams>,
    async execute(_id, params: Static<typeof EditParams>) {
      try {
        const planBlocked = ctx.planGate?.();
        if (planBlocked) return fail(planBlocked);
        // If the agent config declares allowed paths, restrict edits to those.
        if (ctx.allowedPaths && ctx.allowedPaths.length > 0) {
          const pathsToCheck: string[] = [];
          if (params.path) pathsToCheck.push(params.path);
          if (params.files) {
            for (const f of params.files) {
              if (f.path) pathsToCheck.push(f.path);
            }
          }
          for (const p of pathsToCheck) {
            const normalized = p.replace(/\\/g, "/").replace(/^\.\//, "");
            if (normalized === ".machine_code/issues" || normalized.startsWith(".machine_code/issues/")) {
              return fail(`raw edit of .machine_code/issues/ is forbidden; use issue:create or issue:update (issue:delete is human-only) (got: ${p})`);
            }
            const match = ctx.allowedPaths.some(
              (allowed) => normalized === allowed || normalized.startsWith(allowed.endsWith("/") ? allowed : allowed + "/"),
            );
            if (!match) {
              return fail(
                `edit is restricted to: ${ctx.allowedPaths.join(", ")} for this role; got: ${p}`,
              );
            }
          }
        } else {
          const pathsToCheck: string[] = [];
          if (params.path) pathsToCheck.push(params.path);
          if (params.files) {
            for (const f of params.files) {
              if (f.path) pathsToCheck.push(f.path);
            }
          }
          for (const p of pathsToCheck) {
            const normalized = p.replace(/\\/g, "/").replace(/^\.\//, "");
            if (normalized === ".machine_code/issues" || normalized.startsWith(".machine_code/issues/")) {
              return fail(`raw edit of .machine_code/issues/ is forbidden; use issue:create or issue:update (issue:delete is human-only) (got: ${p})`);
            }
          }
        }
        // Cross-file form: every file validates first, then all write.
        // Nothing is written when any file fails, so one call replaces one
        // per file with a single all-or-nothing report. When both forms are
        // present (hedging models fill every field), files[] wins and the
        // single-file fields are ignored — failing here costs a call to
        // learn what ignoring them teaches for free.
        if (params.files && params.files.length > 0) {
          const mergedFiles = mergeDuplicateFileEntries(params.files);
          if ("error" in mergedFiles) return fail(mergedFiles.error);
          const plans: PlannedFileEdit[] = [];
          const errors: string[] = [];
          for (const [index, file] of mergedFiles.entries()) {
            const planned = await planSingleFileEdit(ctx.root, { ...file, path: file.path ?? "" }, ctx.namedBlocksDir);
            if ("error" in planned) errors.push(`files[${index}]${file.path ? ` ${file.path}` : ""}: ${planned.error}`);
            else plans.push(planned);
          }
          if (errors.length > 0) {
            return fail(
              `nothing applied — ${errors.length} file(s) failed validation:\n${errors.join("\n")}\n` +
                "Fix the arguments or re-read the target and change the call shape; do not resend the same call unchanged.",
            );
          }
          for (const plan of plans) writeFileSync(plan.abs, plan.next, "utf8");
          const hunks = plans.reduce((sum, plan) => sum + plan.changes.length, 0);
          const out: string[] = [`applied edits to ${plans.length} file(s), ${hunks} hunk(s):`];
          if (plans.length === 1) {
            out.push("(one file per call works, but batch independent files in one files[] call)");
          }
          let used = 0;
          for (const [planIndex, plan] of plans.entries()) {
            out.push(plan.summary);
            const rendered = renderEditResult(
              mergedFiles[planIndex]!.path ?? plan.abs,
              plan.next,
              plan.changes,
              Math.max(0, 3000 - used),
            );
            used += rendered.length;
            if (rendered) out.push(rendered);
          }
          return ok(out.join("\n"));
        }
        const planned = await planSingleFileEdit(ctx.root, { ...params, path: params.path ?? "" }, ctx.namedBlocksDir);
        if ("error" in planned) return fail(planned.error);
        writeFileSync(planned.abs, planned.next, "utf8");
        const rendered = renderEditResult(params.path ?? "file", planned.next, planned.changes);
        return ok(planned.summary + (rendered ? `\n${rendered}` : ""));
      } catch (error) {
        return fail(error instanceof Error ? error.message : String(error));
      }
    },
  };
}

/* ------------------------------------------------------------------ search */

const SEARCH_MODES: readonly string[] = [
  "auto", "map", "files", "outline", "sections", "text", "structure", "json", "yaml",
  "definition", "references", "symbols", "info", "semantic", "graph", "locate",
];

const SearchParams = Type.Object({
  pattern: Type.Optional(Type.String({ description: "What to find: an identifier, a path, or a regex. The harness routes automatically: identifier → definitions + references with read anchors; file path → outline; anything else → text search with context." })),
  path: Type.Optional(Type.String({ description: "Directory or file to scope the search (default: worktree root). A bare file path returns its outline." })),
  paths: Type.Optional(
    Type.Array(Type.String(), {
      description: "Specific files or directories to search. Use instead of path.",
    }),
  ),
  line: Type.Optional(Type.Number({ description: "1-based line. With column + path, answers definition + references + hover at that position." })),
  column: Type.Optional(Type.Number({ description: "1-based column. With line + path, answers definition + references + hover at that position." })),
  language: Type.Optional(Type.String({ description: "Language id, e.g. typescript, python, rust. Default: infer from path." })),
  limit: Type.Optional(Type.Number({ description: "Max results (default 200)." })),
});

async function exec(
  binary: string,
  args: string[],
  cwd: string,
  capBytes: number,
): Promise<AgentToolResult<undefined>> {
  const result = await runProc(binary, args, { cwd, timeoutMs: 30_000 });
  if (result.outcome === "spawn-error") {
    return fail(`configuration gap: ${result.spawnError}`);
  }
  if (result.outcome === "timeout") {
    return fail(`${binary} timed out after 30s (process group killed)`);
  }
  if (result.code !== 0 && result.stdout.length === 0) {
    // rg/ast-grep exit 1 for "no matches" — not a tool error.
    if (result.code === 1) return ok("no matches");
    return fail(`${binary} exited ${result.code}: ${result.stderr.trim() || "(no stderr)"}`);
  }
  return ok(capText(result.stdout.trimEnd(), capBytes).text || "no matches");
}

const POSITION_MODES = new Set(["definition", "references", "info"]);

/** Weak models serialize absent optionals as the string "null". A null mode
 * means "no mode asked for", so drop it (the default applies); null entries
 * in paths are never real targets. The pattern itself is left alone — "null"
 * is legitimate search text. path and paths together mean the union: fold a
 * real path into the paths list instead of failing. */
function cleanSearchArgs(args: unknown): unknown {
  if (!args || typeof args !== "object" || Array.isArray(args)) return args;
  const out = { ...(args as Record<string, unknown>) };
  let changed = false;
  const isNullish = (value: unknown): boolean =>
    typeof value === "string" && (value.trim() === "null" || value.trim() === "undefined");
  if (isNullish(out.mode)) {
    delete out.mode;
    changed = true;
  }
  if (isNullish(out.path)) {
    delete out.path;
    changed = true;
  }
  if (Array.isArray(out.paths)) {
    const kept = out.paths.filter((item) => !isNullish(item));
    if (kept.length !== out.paths.length) {
      if (kept.length > 0) out.paths = kept;
      else delete out.paths;
      changed = true;
    }
  }
  if (typeof out.path === "string" && Array.isArray(out.paths) && out.paths.length > 0) {
    out.paths = [out.path, ...out.paths.filter((item) => item !== out.path)];
    delete out.path;
    changed = true;
  }
  return changed ? out : args;
}

/** Files above this size get a line count before any hint decision. */
const LARGE_FILE_BYTES = 40 * 1024;
/** A hit file with more lines than this earns a read-around hint. */
const LARGE_FILE_LINES = 800;

/** Append a read-around hint for hits inside huge files. A bare `path:line:`
 * match in a 5,000-line file invites another dozen offset pages; one line
 * naming `read { around }` points at the one call that resolves it. Only
 * files above LARGE_FILE_LINES are named, at most three, each with its first
 * hit line. Never fires on "no matches". */
function withLargeFileHint(root: string, text: string): string {
  if (!text || text === "no matches") return text;
  const hits = new Map<string, number>();
  for (const line of text.split("\n")) {
    const match = /^(.+?):(\d+)[:-]/.exec(line);
    if (!match || hits.has(match[1]!)) continue;
    if (hits.size >= 8) break;
    hits.set(match[1]!, Number(match[2]));
  }
  const notes: string[] = [];
  for (const [rel, line] of hits) {
    if (notes.length >= 3) break;
    let size = 0;
    try {
      size = statSync(resolveWithin(root, rel)).size;
    } catch {
      continue;
    }
    if (size < LARGE_FILE_BYTES) continue;
    let lines = 0;
    try {
      const raw = readFileSync(resolveWithin(root, rel), "utf8");
      lines = raw.split("\n").length;
    } catch {
      continue;
    }
    if (lines > LARGE_FILE_LINES) {
      notes.push(
        `[${rel} is ${lines} lines; page it with read { "path": "${rel}", "around": ${line} } or batch read { "symbols": [...] }, not offset pages]`,
      );
    }
  }
  return notes.length > 0 ? `${text}\n${notes.join("\n")}` : text;
}

export function searchTool(ctx: ToolContext): AgentTool<typeof SearchParams> {
  return {
    name: "search",
    label: "search",
    description:
      "Find code by identifier, file path, or regex. Smart dispatch: identifier → symbol lookup " +
      "(definition + references + read anchors); file path → outline; regex → grep-like text matches. " +
      "Use inspect for one-shot symbol+references+source. grep for raw text search scoped to a path.",
    parameters: SearchParams,
    prepareArguments: (args) => cleanSearchArgs(args) as Static<typeof SearchParams>,
    async execute(_id, params: Static<typeof SearchParams>) {
      const scope = params.path ? resolveFor(ctx, params.path) : ctx.root;
      // `mode` is intentionally absent from the model-visible schema: the
      // harness routes every query itself. It is still honored when present
      // (tests, internal callers), with auto as the default.
      const requestedMode = (params as unknown as { mode?: string }).mode ?? "auto";
      let mode = requestedMode;
      if (mode === "auto") {
        if (params.path) {
          try {
            // A pattern plus a file path asks for matches inside that file;
            // a bare file path asks for its outline.
            mode = statSync(scope).isFile() ? (params.pattern ? "text" : "outline") : "text";
          } catch {
            mode = "text";
          }
        } else if (params.pattern && /^[A-Za-z_$][\w$]*$/.test(params.pattern.trim())) {
          mode = "locate";
        } else {
          mode = "text";
        }
      }
      if (!SEARCH_MODES.includes(mode)) {
        return fail(`unknown search mode "${mode}". Use one of: ${SEARCH_MODES.join(", ")}.`);
      }
      const limit = Math.max(1, Math.floor(params.limit ?? 200));
      // Text search as a callable unit: `locate` composes it with symbol
      // lookup, and the no-match pointer needs the raw result. Returns raw
      // matches; callers add presentation.
      const execTextSearch = async (): Promise<AgentToolResult<undefined>> => {
        if (!params.pattern) return fail("text mode requires a pattern");
        if (params.path && params.paths && params.paths.length > 0) {
          return fail("text mode accepts path or paths, not both");
        }
        // rg needs a directory as cwd. When the caller scopes to one file,
        // run from the worktree root and pass the file explicitly.
        const scopeIsFile = (() => {
          try {
            return statSync(scope).isFile();
          } catch {
            return false;
          }
        })();
        if (scopeIsFile && isSecretPath(toRelative(ctx.root, scope))) return ok("no matches");
        const args = [
          "--line-number",
          "--with-filename",
          "--max-count",
          String(limit),
          "--context",
          "2",
          ...excludeGlobs(),
          "--",
          params.pattern,
        ];
        if (params.paths && params.paths.length > 0) {
          const targets = params.paths.map((path) => resolveWithin(ctx.root, path));
          const visible = targets.filter((target) => !isSecretPath(toRelative(ctx.root, target)));
          if (visible.length === 0) return ok("no matches");
          args.push(...visible);
          const result = await exec("rg", args, ctx.root, SEARCH_CAP_BYTES);
          if (result.isError) return result;
          // rg prints absolute targets; keep state and model paths repo-relative.
          const text = result.content
            .map((item) => (item.type === "text" ? item.text : ""))
            .join("\n")
            .replaceAll(`${ctx.root}/`, "");
          return ok(text);
        }
        // Always run from the worktree root and pass the scope as a target.
        // With cwd=scope, rg prints paths relative to that directory, which
        // the state ingester then stores as bogus root-relative files.
        if (scopeIsFile || scope !== ctx.root) args.push(toRelative(ctx.root, scope));
        const scoped = await exec("rg", args, ctx.root, SEARCH_CAP_BYTES);
        if (scoped.isError) return scoped;
        return ok(
          scoped.content
            .map((item) => (item.type === "text" ? item.text : ""))
            .join("\n"),
        );
      };
      const runText = async (): Promise<AgentToolResult<undefined>> => {
        const found = await execTextSearch();
        if (found.isError) return found;
        return ok(
          withLargeFileHint(
            ctx.root,
            found.content
              .map((item) => (item.type === "text" ? item.text : ""))
              .join("\n"),
          ),
        );
      };
      // Position query: path + line + column answers definition, references,
      // and hover in one call instead of three LSP round trips. Like the
      // outline path below, the server only starts when the run supplies a
      // process supervisor: a library call or a test must never spawn a
      // detached LSP server that outlives its caller. The fallback still
      // answers the position with the file's outline.
      const runAtPosition = async (
        outlinePath: string,
        line: number,
        column: number,
      ): Promise<AgentToolResult<undefined>> => {
        const header = `${outlinePath}:${line}:${column}`;
        const language = ctx.processes ? params.language ?? languageForPath(outlinePath) : null;
        const abs = resolveWithin(ctx.root, outlinePath);
        const pos = { line: line - 1, character: column - 1 };
        if (language) {
          const { lspClientFor, serverAvailable } = await import("../lsp/index.js");
          if (serverAvailable(language)) {
            const client = lspClientFor(ctx.root, language, ctx.processes);
            if (client) {
              const [defs, refs, hover] = await Promise.all([
                client.definition(abs, pos),
                client.references(abs, pos),
                client.hover(abs, pos),
              ]);
              if (defs !== null || refs !== null || hover !== null) {
                const parts: string[] = [];
                if (defs && defs.length > 0) {
                  parts.push(
                    `definition:\n${defs.map((loc) => `${loc.uri.replace("file://", "")}:${loc.range.start.line + 1}:${loc.range.start.character + 1}`).join("\n")}`,
                  );
                }
                if (refs && refs.length > 0) {
                  parts.push(
                    `references (${refs.length}):\n${refs.slice(0, limit).map((loc) => `${loc.uri.replace("file://", "")}:${loc.range.start.line + 1}:${loc.range.start.character + 1}`).join("\n")}`,
                  );
                }
                if (hover) {
                  const info =
                    typeof hover.contents === "string"
                      ? hover.contents
                      : ((hover.contents as { value?: string }).value ?? JSON.stringify(hover.contents));
                  if (info) parts.push(`info:\n${info}`);
                }
                if (parts.length > 0) {
                  return ok([header, ...parts, `next: read { "path": "${outlinePath}", "around": ${line} }`].join("\n"));
                }
              }
            }
          }
        }
        const file = await outlineFile(ctx.root, outlinePath);
        if (!file) {
          try {
            if (statSync(resolveWithin(ctx.root, outlinePath)).isDirectory()) {
              return fail(directoryOutlineHint(ctx.root, outlinePath, params.pattern));
            }
          } catch {}
          let hint = "";
          try {
            const alt = missingFileHint(resolveWithin(ctx.root, outlinePath));
            if (alt) hint = ` Did you mean ${alt}?`;
          } catch {}
          return fail(`no outline for "${outlinePath}" (binary, missing, or unreadable).${hint}`);
        }
        return ok(
          [
            header,
            `${file.path} (${file.lines} lines${language ? `; LSP ${language} unavailable` : "; outline only — no LSP in this context"})`,
            renderOutline(file) || "(no symbols)",
            `next: read { "path": "${outlinePath}", "around": ${line} }`,
          ].join("\n"),
        );
      };
      if (
        requestedMode === "auto" &&
        params.line != null &&
        params.column != null &&
        typeof params.path === "string"
      ) {
        return runAtPosition(params.path, params.line, params.column);
      }
      try {
        switch (mode) {
          case "files": {
            if (params.pattern === "*") {
              return fail('files pattern "*" matches everything; use mode "map" or a specific glob');
            }
            const scopeIsFile = (() => {
              try {
                return statSync(scope).isFile();
              } catch {
                return false;
              }
            })();
            const matchers = params.pattern
              ? expandGlobBraces(params.pattern).map((pattern) => globToRegExp(pattern))
              : [];
            if (scopeIsFile) {
              const rel = toRelative(ctx.root, scope);
              if (isSecretPath(rel)) return ok("no matches");
              const match = matchers.length === 0 || matchers.some((matcher) => matcher.test(rel));
              return ok(match ? rel : "no matches");
            }
            // Never pass a positive glob to rg for a listing: positive globs
            // override .gitignore and would expose ignored or secret files.
            const result = await runProc("rg", ["--files", ...excludeGlobs()], {
              cwd: scope,
              timeoutMs: 30_000,
            });
            if (result.outcome === "spawn-error") return fail(`configuration gap: ${result.spawnError}`);
            if (result.outcome === "timeout") return fail("rg timed out after 30s (process group killed)");
            if (result.code !== 0 && result.stdout.length === 0) {
              if (result.code === 1) return ok("no matches");
              return fail(`rg exited ${result.code}: ${result.stderr.trim() || "(no stderr)"}`);
            }
            const all = result.stdout.split("\n").filter(Boolean);
            // `rg` lists paths relative to the scope. Match both forms so a
            // caller can pass path=test with pattern=test/*.js, and always
            // return repo-relative paths to the model.
            const rootRelative = (file: string): string => toRelative(ctx.root, join(scope, file));
            const filtered = matchers.length > 0
              ? all.filter((file) => {
                  const rooted = rootRelative(file);
                  return matchers.some((matcher) => matcher.test(file) || matcher.test(rooted));
                })
              : all;
            const listed = filtered.map(rootRelative);
            return ok(capText(listed.join("\n"), SEARCH_CAP_BYTES).text || "no matches");
          }
          case "text": {
            const found = await runText();
            if (found.isError) return found;
            const text = found.content
              .map((item) => (item.type === "text" ? item.text : ""))
              .join("\n");
            if (text === "no matches" && params.pattern) {
              // A bare "no matches" costs a turn and teaches nothing. The
              // usual causes are a case-mismatched identifier or a symbol
              // the model has not named exactly; point at the call that
              // answers either way.
              return ok(
                `no matches for "${params.pattern}"\n` +
                  `[try grep { "pattern": "${params.pattern}", "ignoreCase": true }, a shorter regex, ` +
                  `or glob { "pattern": "**/*.ts" } to see the file set]`,
              );
            }
            return found;
          }
          case "locate": {
            // One call answering "where is this defined and used": symbol
            // definitions plus every text reference with enclosing code and
            // the read call that resolves each file. No follow-up needed.
            if (!params.pattern) return fail("locate mode requires an identifier pattern");
            const query = params.pattern.trim();
            const built = await buildRepoMap(ctx.root);
            const defs: string[] = [];
            if (scope && params.path) {
              try {
                if (statSync(scope).isFile()) {
                  const rel = toRelative(ctx.root, scope);
                  const file = built.map.files.find((entry) => entry.path === rel) ??
                    (await outlineFile(ctx.root, rel));
                  for (const symbol of file?.symbols ?? []) {
                    if (symbol.name.toLowerCase().includes(query.toLowerCase())) {
                      defs.push(`${rel}:${symbol.line} ${symbol.kind} ${symbol.name}`);
                    }
                    if (defs.length >= 10) break;
                  }
                } else {
                  defs.push(...findSymbols(built.map, query, 10));
                }
              } catch {
                defs.push(...findSymbols(built.map, query, 10));
              }
            } else {
              defs.push(...findSymbols(built.map, query, 10));
            }
            const refs = await execTextSearch();
            if (refs.isError) {
              return refs;
            }
            const raw = refs.content
              .map((item) => (item.type === "text" ? item.text : ""))
              .join("\n");
            if (!raw || raw === "no matches") {
              return ok(
                defs.length > 0
                  ? `locate "${query}": ${defs.length} definition(s), no references\ndefinitions:\n${defs.join("\n")}`
                  : `no matches for "${query}"\n` +
                    `[try grep { "pattern": "${query}", "ignoreCase": true } or a shorter identifier]`,
              );
            }
            const outlines = new Map<string, Awaited<ReturnType<typeof outlineFile>>>();
            const filesInOrder: string[] = [];
            for (const line of raw.split("\n")) {
              const match = /^(.+?):(\d+)[:-]/.exec(line);
              if (match && !filesInOrder.includes(match[1]!)) filesInOrder.push(match[1]!);
              if (filesInOrder.length >= 7) break;
            }
            const annotate = filesInOrder.length <= 6;
            if (annotate) {
              for (const rel of filesInOrder) {
                try {
                  outlines.set(rel, await outlineFile(ctx.root, rel));
                } catch {
                  outlines.set(rel, null);
                }
              }
            }
            let references = 0;
            const anchors: Array<{ path: string; line: number }> = [];
            const rendered = raw.split("\n").map((line) => {
              const match = /^(.+?):(\d+):(.*)$/.exec(line);
              if (!match) return line;
              references += 1;
              const rel = match[1]!;
              const lineNo = match[2]!;
              const code = match[3]!;
              if (!anchors.some((anchor) => anchor.path === rel)) {
                anchors.push({ path: rel, line: Number(lineNo) });
              }
              if (!annotate) return line;
              const file = outlines.get(rel);
              const container = file ? rangeAround(file, Number(lineNo)) : null;
              return container && container.name ? `${rel}:${lineNo} [in ${container.name}]${code}` : line;
            });
            const next = anchors.slice(0, 3).map(
              (anchor) => `read { "path": "${anchor.path}", "around": ${anchor.line} }`,
            );
            return ok(
              [
                `locate "${query}": ${defs.length} definition(s), ${references} reference(s)`,
                ...(defs.length > 0 ? ["definitions:", ...defs] : []),
                "references:",
                ...rendered,
                ...(next.length > 0 ? [`next: ${next.join(" · ")}`] : []),
              ].join("\n"),
            );
          }
          case "map": {
            const built = await buildRepoMap(ctx.root);
            return ok(
              renderRepoMap(built.map, {
                path: params.path,
                maxBytes: 32 * 1024,
              }) || "no files",
            );
          }
          case "graph": {
            const built = await buildRepoMap(ctx.root);
            return ok(
              renderModuleGraph(built.map, params.pattern ?? params.path ?? "", 16 * 1024),
            );
          }
          case "sections": {
            // Comment headings inside one large file. A giant function can
            // hide every useful block from a top-level outline.
            const sectionPath = params.path ?? params.pattern;
            if (!sectionPath) return fail('sections mode requires a path (e.g. "src/tui.ts")');
            const abs = resolveWithin(ctx.root, sectionPath);
            if (isSecretPath(toRelative(ctx.root, abs))) return ok("no matches");
            assertRegularFile(abs);
            if (isBinaryFile(abs)) return fail(`refusing to read a binary file: ${sectionPath}`);
            const text = readFileSync(abs, "utf8");
            const lines = text.split("\n");
            const found = documentSections(text, sectionPath).map((heading) => `${heading.line}: ${heading.text}`);
            if (found.length === 0) return ok(`no section headings in ${sectionPath}; use map { "action": "outline" } or grep`);
            return ok(`${sectionPath} (${lines.length} lines)\n${found.slice(0, limit).join("\n")}`);
          }
          case "outline": {
            // Accept the path in `pattern` too: models often put the filename
            // there before they learn the schema.
            const outlinePath = params.path ?? params.pattern;
            if (!outlinePath) return fail('outline mode requires a path (e.g. "src/file.ts")');
            // LSP document symbols see nested containers and give line:column
            // positions. Fall back to the deterministic top-level outline.
            const language = params.language ?? languageForPath(outlinePath);
            // A real run supplies the process supervisor. Without it, do not
            // start a detached LSP server from a library call or a test.
            if (language && ctx.processes) {
              const { formatDocumentSymbols, lspClientFor, serverAvailable } = await import("../lsp/index.js");
              if (serverAvailable(language)) {
                const client = lspClientFor(ctx.root, language, ctx.processes);
                if (client) {
                  const symbols = await client.documentSymbols(resolveWithin(ctx.root, outlinePath));
                  if (symbols && symbols.length > 0) {
                    const formatted = formatDocumentSymbols(symbols, outlinePath);
                    if (formatted.length > 0) {
                      const query = params.path ? (params.pattern ?? "").toLowerCase() : "";
                      const filtered = query
                        ? formatted.filter((line) => line.toLowerCase().includes(query))
                        : formatted;
                      return ok(
                        `${outlinePath} (LSP symbols)\n${(filtered.length > 0 ? filtered : formatted).slice(0, limit).join("\n")}`,
                      );
                    }
                  }
                }
              }
            }
            const file = await outlineFile(ctx.root, outlinePath);
            if (!file) {
              try {
                if (statSync(resolveWithin(ctx.root, outlinePath)).isDirectory()) {
                  return fail(directoryOutlineHint(ctx.root, outlinePath, params.pattern));
                }
              } catch {}
              let hint = "";
              try {
                const alt = missingFileHint(resolveWithin(ctx.root, outlinePath));
                if (alt) hint = ` Did you mean ${alt}?`;
              } catch {}
              return fail(`no outline for "${outlinePath}" (binary, missing, or unreadable).${hint}`);
            }
            return ok(
              `${file.path} (${file.lines} lines)\n${renderOutline(file) || "(no symbols)"}`,
            );
          }
          case "json":
          case "yaml": {
            const binary = mode === "json" ? "jq" : "yq";
            if (!params.pattern) return fail(`${mode} mode requires a query pattern`);
            if (!params.path) return fail(`${mode} mode scopes to one document: pass its path`);
            const abs = resolveWithin(ctx.root, params.path);
            assertRegularFile(abs);
            return await exec(binary, [params.pattern, abs], ctx.root, SEARCH_CAP_BYTES);
          }
          case "structure": {
            if (!params.pattern) return fail("structure mode requires an ast-grep pattern");
            // Explicit "." path: without one ast-grep reads stdin and hangs.
            return await exec(
              "ast-grep",
              ["run", "--pattern", params.pattern, "--heading", "always", "."],
              scope,
              SEARCH_CAP_BYTES,
            );
          }
          default: {
            if (mode === "symbols") {
              const language = params.language ?? (params.path ? languageForPath(params.path) : null);
              if (language) {
                const { formatDocumentSymbols, formatSymbols, lspClientFor, serverAvailable } = await import("../lsp/index.js");
                if (serverAvailable(language)) {
                  const client = lspClientFor(ctx.root, language, ctx.processes);
                  if (client) {
                    if (params.path) {
                      const symbols = await client.documentSymbols(resolveWithin(ctx.root, params.path));
                      if (symbols && symbols.length > 0) {
                        const formatted = formatDocumentSymbols(symbols, params.path);
                        if (formatted.length > 0) {
                          const query = (params.pattern ?? "").toLowerCase();
                          const filtered = query
                            ? formatted.filter((line) => line.toLowerCase().includes(query))
                            : formatted;
                          return ok((filtered.length > 0 ? filtered : formatted).slice(0, limit).join("\n"));
                        }
                      }
                    } else {
                      const symbols = await client.workspaceSymbols(params.pattern ?? "");
                      if (symbols && symbols.length > 0) {
                        return ok(formatSymbols(symbols.slice(0, limit)).join("\n"));
                      }
                    }
                  }
                }
              }
              const built = await buildRepoMap(ctx.root);
              let scopedMap = built.map;
              if (params.path) {
                const scopedPath = toRelative(ctx.root, resolveWithin(ctx.root, params.path));
                const file =
                  built.map.files.find((entry) => entry.path === scopedPath) ??
                  (await outlineFile(ctx.root, scopedPath));
                scopedMap = { ...built.map, files: file ? [file] : [] };
              }
              const hits = findSymbols(scopedMap, params.pattern ?? "", limit);
              const note = language ? `\n[LSP ${language} unavailable or empty; used repo map]` : "";
              if (hits.length === 0) {
                // An explicit symbols query with no hits is a dead end that
                // costs a turn and teaches nothing. Point at the call that
                // answers instead of leaving the model to guess it.
                return ok(
                  `no symbols matching "${params.pattern ?? ""}"${note}\n` +
                    `[try map { "action": "locate", "pattern": "${params.pattern ?? ""}" } for definitions + references, or grep for strings]`,
                );
              }
              return ok(hits.join("\n") + note);
            }
            if (POSITION_MODES.has(mode)) {
              if (!params.path || params.line == null || params.column == null) {
                return fail(`LSP mode "${mode}" requires path + line + column`);
              }
              const language = params.language ?? languageForPath(params.path);
              if (!language) {
                return fail(`no LSP server for ${params.path}; use outline, text, or structure`);
              }
              const spec = serverForLanguage(language);
              if (!spec) return fail(`no LSP server for language "${language}"`);
              const { lspClientFor, serverAvailable } = await import("../lsp/index.js");
              if (!serverAvailable(language)) {
                return fail(
                  `LSP ${language} unavailable (${spec.name}). Install: ${spec.install}. ` +
                  "Fallback: outline, text, or structure.",
                );
              }
              const abs = resolveWithin(ctx.root, params.path);
              const client = lspClientFor(ctx.root, language, ctx.processes);
              if (!client) return fail(`LSP ${language} unavailable. Fallback: outline, text, or structure.`);
              const pos = { line: params.line - 1, character: params.column - 1 };
              if (mode === "definition") {
                const locs = await client.definition(abs, pos);
                if (locs === null) return fail("LSP server did not respond. For TypeScript, ensure typescript is installed in the project. Fallback: outline, text, or structure.");
                if (locs.length === 0) return ok("no definition");
                return ok(locs.map((l) => `${l.uri.replace("file://", "")}:${l.range.start.line + 1}:${l.range.start.character + 1}`).join("\n"));
              }
              if (mode === "references") {
                const locs = await client.references(abs, pos);
                if (locs === null) return fail("LSP server did not respond. For TypeScript, ensure typescript is installed in the project. Fallback: outline, text, or structure.");
                if (locs.length === 0) return ok("no references");
                return ok(locs.map((l) => `${l.uri.replace("file://", "")}:${l.range.start.line + 1}:${l.range.start.character + 1}`).join("\n"));
              }
              if (mode === "info") {
                const hover = await client.hover(abs, pos);
                if (hover === null) return fail("LSP server did not respond. For TypeScript, ensure typescript is installed in the project. Fallback: outline, text, or structure.");
                if (!hover) return ok("no info");
                const content = typeof hover.contents === "string" ? hover.contents : (hover.contents as { value?: string }).value ?? JSON.stringify(hover.contents);
                return ok(content);
              }
              return fail(`unknown LSP mode: ${mode}`);
            }
            return fail(`unknown search mode: ${mode}`);
          }
        }
      } catch (error) {
        return fail(error instanceof Error ? error.message : String(error));
      }
    },
  };
}

/* --------------------------------------------------------------------- map */

const MAP_ACTIONS = [
  "overview",
  "outline",
  "symbols",
  "locate",
  "references",
  "definition",
  "info",
  "semantic",
  "graph",
  "sections",
  "structural",
] as const;

const MapParams = Type.Object({
  action: Type.Union(
    MAP_ACTIONS.map((action) => Type.Literal(action)),
    {
      description:
        "overview: repo map; outline: file symbols/sections; symbols: find a symbol by name; " +
        "locate: definitions + text references for an identifier; references: LSP references at path:line:column; " +
        "definition/info: LSP definition or type at path:line:column; semantic: module concept search; " +
        "graph: module imports; sections: headings in one file; structural: ast-grep pattern.",
    },
  ),
  pattern: Type.Optional(Type.String({ description: "Symbol name, concept query, module, ast-grep pattern, or outline filter." })),
  path: Type.Optional(Type.String({ description: "File or directory scope (repo-relative)." })),
  line: Type.Optional(Type.Number({ description: "1-based line for LSP definition/references/info." })),
  column: Type.Optional(Type.Number({ description: "1-based column for LSP definition/references/info." })),
  language: Type.Optional(Type.String({ description: "Language id for LSP, e.g. typescript or python." })),
  limit: Type.Optional(Type.Number({ description: "Max results (default 20)." })),
});

const MAP_MODES: Record<(typeof MAP_ACTIONS)[number], string> = {
  overview: "map",
  outline: "outline",
  symbols: "symbols",
  locate: "locate",
  references: "references",
  definition: "definition",
  info: "info",
  semantic: "semantic",
  graph: "graph",
  sections: "sections",
  structural: "structure",
};

function cleanMapArgs(args: unknown): unknown {
  if (!args || typeof args !== "object" || Array.isArray(args)) return args;
  const out = { ...(args as Record<string, unknown>) };
  let changed = false;
  for (const key of ["pattern", "path", "line", "column", "language", "limit"] as const) {
    const value = out[key];
    if (value === null || value === undefined) {
      delete out[key];
      changed = true;
    } else if (
      typeof value === "string" &&
      (value.trim() === "" || value.trim() === "null" || value.trim() === "undefined")
    ) {
      delete out[key];
      changed = true;
    }
  }
  for (const key of ["line", "column", "limit"] as const) {
    const value = out[key];
    if (typeof value === "string" && value.trim() !== "" && Number.isFinite(Number(value))) {
      out[key] = Number(value);
      changed = true;
    }
  }
  return changed ? out : args;
}

/**
 * Code-structure search over the deterministic repo map, the module index,
 * and LSP. Raw text is `grep`; paths are `glob`; file contents are `read`.
 */
/** Candidate files when a caller hands `outline` a directory. A bare error
 * costs a turn; naming the files lets the next call be a targeted outline. */
const OUTLINE_HINT_EXCLUDES = new Set([
  ".git", "node_modules", "dist", "build", "target", "coverage", ".next", ".cache", "vendor", "__pycache__",
]);
const OUTLINE_HINT_EXTS = /\.(?:ts|tsx|js|jsx|mjs|cjs|py|go|rs|rb|java|kt|c|h|cc|cpp|cs|md)$/i;

function directoryOutlineHint(root: string, relDir: string, needle?: string): string {
  let abs = "";
  try {
    abs = resolveWithin(root, relDir || ".");
    if (!statSync(abs).isDirectory()) return "";
  } catch {
    return "";
  }
  const files: string[] = [];
  const walk = (dir: string, depth: number): void => {
    if (depth > 4 || files.length >= 200) return;
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch {
      return;
    }
    for (const name of names) {
      if (name.startsWith(".") || OUTLINE_HINT_EXCLUDES.has(name)) continue;
      const next = join(dir, name);
      let isDir = false;
      try {
        isDir = statSync(next).isDirectory();
      } catch {
        continue;
      }
      if (isDir) walk(next, depth + 1);
      else if (OUTLINE_HINT_EXTS.test(name)) files.push(toRelative(root, next));
    }
  };
  walk(abs, 0);
  const wanted = needle?.trim().toLowerCase() ?? "";
  const matches = wanted ? files.filter((file) => file.toLowerCase().includes(wanted)) : files;
  const shown = (matches.length > 0 ? matches : files).slice(0, 8);
  const rel = toRelative(root, abs) || ".";
  if (shown.length === 0) return `"${rel}" is a directory; outline needs a file path.`;
  const more = (matches.length > 0 ? matches : files).length - shown.length;
  return (
    `"${rel}" is a directory; outline needs a file path. ` +
    `Candidates: ${shown.join(", ")}${more > 0 ? ` (+${more} more)` : ""}.`
  );
}

export function mapTool(ctx: ToolContext): AgentTool<typeof MapParams> {
  return {
    name: "map",
    label: "map",
    description:
      "Understand code structure: overview (directory listing with symbol counts), outline (one file's " +
      "top-level symbols), sections (comment banners in a large file), render (full repo map dump). " +
      "Prefer inspect for symbol definitions, references, and file outlines — map is lighter weight " +
      "for quick directory/file overviews. Use grep for raw text, glob for paths.",
    parameters: MapParams,
    prepareArguments: (args) => cleanMapArgs(args) as Static<typeof MapParams>,
    async execute(id, params: Static<typeof MapParams>) {
      const search = searchTool(ctx);
      const mode = MAP_MODES[params.action];
      // Path-oriented actions get one routing accommodation the search tool
      // already makes for files: models put the target in `pattern` before
      // they learn the schema. Honor it when it names an existing path, so a
      // scoped overview is scoped (not a whole-repo dump) and an outline of a
      // file is an outline (not a directory error).
      const PATH_ACTIONS = new Set(["overview", "outline", "sections", "graph"]);
      let path = params.path;
      let pattern = params.pattern;
      if (PATH_ACTIONS.has(params.action)) {
        const asAbs = (value?: string): string | null => {
          const raw = value?.trim();
          if (!raw || raw.toLowerCase() === "null" || raw === ".") return null;
          try {
            return resolveWithin(ctx.root, raw);
          } catch {
            return null;
          }
        };
        const kind = (abs: string | null): "file" | "dir" | null => {
          if (!abs) return null;
          try {
            const st = statSync(abs);
            return st.isFile() ? "file" : st.isDirectory() ? "dir" : null;
          } catch {
            return null;
          }
        };
        const pathKind = kind(asAbs(path));
        const patternKind = kind(asAbs(pattern));
        const pathUsable = pathKind === "file" || (params.action !== "outline" && pathKind === "dir");
        if (!pathUsable && patternKind) {
          path = pattern;
          pattern = undefined;
        }
      }
      return search.execute(id, {
        mode,
        pattern,
        path,
        line: params.line,
        column: params.column,
        language: params.language,
        limit: params.limit ?? 20,
      } as Static<typeof SearchParams>);
    },
  };
}

/* ----------------------------------------------------------------- command */

const CommandParams = Type.Object({
  action: Type.Union([Type.Literal("describe"), Type.Literal("list"), Type.Literal("run")], {
    description: "list returns every schema in one call; describe returns one; run executes it.",
  }),
  name: Type.Optional(Type.String({ description: "Command name, e.g. core:status (describe/run)." })),
  args: Type.Optional(
    Type.Record(Type.String(), Type.Unknown(), { description: "Typed arguments for run." }),
  ),
});

const CORE_TOOL_NAMES = new Set([
  "read",
  "write",
  "edit",
  "map",
  "glob",
  "grep",
  "command",
  "context",
  "ask",
  "skill",
]);

/** Weak models serialize absent optionals as the string "null". No command
 * is named "null", so treat it as absent instead of failing the call. */
function cleanCommandArgs(args: unknown): unknown {
  if (!args || typeof args !== "object" || Array.isArray(args)) return args;
  const out = { ...(args as Record<string, unknown>) };
  // Accept the common {command, args} spelling as {action:"run", name, args}.
  // Models guess this shape; one shape miss should not cost a turn.
  if (
    out.name === undefined &&
    typeof out.command === "string" &&
    out.command.trim() !== "" &&
    out.command.trim() !== "null"
  ) {
    out.name = out.command;
    out.action = out.action ?? "run";
    delete out.command;
  }
  if (typeof out.name === "string" && (out.name.trim() === "" || out.name.trim() === "null" || out.name.trim() === "undefined")) {
    delete out.name;
  }
  // A name with no action means "run it". Models send {name:"core:status"}
  // and should not lose a turn to a schema correction.
  if (out.action === undefined && typeof out.name === "string" && out.name.trim() !== "") {
    out.action = "run";
  }
  return out;
}

export function commandTool(ctx: ToolContext): AgentTool<typeof CommandParams> {
  return {
    name: "command",
    label: "command",
    description:
      "Run a typed command (core:* or allowlisted). No shell. list shows schemas, describe one, run it.",
    parameters: CommandParams,
    prepareArguments: (args) => cleanCommandArgs(args) as Static<typeof CommandParams>,
    async execute(_id, params: Static<typeof CommandParams>, signal) {
      try {
        if (params.action === "list") {
          // A name with list means describe: the model wants one schema, and
          // failing the call only to name describe would waste a turn.
          if (params.name) return ok(describeCommand(params.name, ctx.commands));
          const items = [...ctx.commands.keys()]
            .sort()
            .map((name) => describeCommand(name, ctx.commands));
          return ok(items.join("\n\n"));
        }
        if (!params.name) return fail(`${params.action} requires a name`);
        if (params.name === "command") {
          // The model is treating this as a shell. Name the actual surface
          // once, instead of repeating "command is a tool" at itself.
          return fail(
            "There is no shell here. The command tool runs typed commands only: " +
              `${[...ctx.commands.keys()].sort().join(", ")}. ` +
              'Example: {"action":"run","name":"core:status","args":{}}.',
          );
        }
        if (CORE_TOOL_NAMES.has(params.name)) {
          const available = !ctx.tools || ctx.tools.includes(params.name);
          return fail(
            available
              ? `${params.name} is a tool, not a command. Call the ${params.name} tool directly with its action/parameters.`
              : `${params.name} is a tool, but this role does not have it. Available tools: ${
                  (ctx.tools ?? []).join(", ") || "(none)"
                }.`,
          );
        }
        if (params.action === "describe") {
          return ok(describeCommand(params.name, ctx.commands));
        }
        // The unbounded Shell command is sudo-only: it can touch any path
        // and run any process. Every mutating role holds code:write, so the
        // generic mutation gate cannot separate sudo from engineer. Gate the
        // sudo:exec capability instead — only the sudo role declares it.
        if (params.name === "exec:run" && !(ctx.capabilities ?? []).includes("sudo:exec")) {
          return fail(`exec:run requires the sudo:exec capability; only the sudo agent may run shell commands`);
        }
        // Acceptance gates (gate:build, gate:test) are runner-owned and run
        // after finish — never by the model. Builds print nothing on success,
        // so a model that can run them re-runs passing builds for reassurance
        // and burns turns in a build loop; worse, a mid-run gate pass proves
        // nothing the runner did not execute itself. Gates call runCommand
        // directly and are unaffected by this refusal.
        // The sudo role is unbounded and owns its own verification: it may run
        // gates on demand. Every other role leaves gates to the runner so a
        // model cannot loop on reassuring build passes.
        if (
          params.name.startsWith("gate:") &&
          params.action === "run" &&
          !(ctx.capabilities ?? []).includes("sudo:exec")
        ) {
          return fail(
            `${params.name} runs in gates after finish; models cannot run gates. ` +
            `Finish the change and the gates run it — gate output comes back to you if it fails.`,
          );
        }
        // Repo scripts (script:<name>) are a different surface from gates:
        // runnable operational commands, trust-gated by allowed_scripts.toml
        // and executed from the run tree's own committed copy (see
        // src/commands/scripts.ts).
        // Mutating roles may run them — an engineer regenerating assets or
        // syncing a mirror is doing the issue's work, not proving a gate.
        // The code:write check below enforces this; the generic read-only
        // mutation gate would also refuse, with a less accurate message.
        // issue-curation:verify is a gate, not a model tool. Letting the model
        // run it mid-run teaches verify-avoidance (observed: one early failure
        // with "nothing changed yet", then never run again). Gates call
        // runCommand directly and are unaffected by this refusal.
        if (
          (params.name === "issue-curation:verify" || params.name === "reference:verify") &&
          params.action === "run"
        ) {
          return fail(
            `${params.name} runs in gates after finish; models cannot run it. ` +
            `Finish the change and the gates run it — gate output comes back to you if it fails.`,
          );
        }
        const spec = ctx.commands.get(params.name);
        // Reference-store writes are curated knowledge, not worktree
        // mutation: the reference role may curate the store even when
        // worktree mutation is off (it never touches the worktree).
        // Conflict resolution is narrower: an issue-writing role may only
        // resolve paths under its allowedPaths (the architect's
        // .machine_code/issues/). The vcs commands themselves refuse to run
        // outside an active merge and refuse paths that are not unmerged;
        // this scoping stops a read-only role from resolving conflicts in
        // source files via take-a-side. Everything else non-readonly needs
        // code:write.
        const referenceWriteCap = (ctx.capabilities ?? []).includes("reference:write");
        const codeWrite = (ctx.capabilities ?? []).includes("code:write");
        const issueWrite = (ctx.capabilities ?? []).includes("issue:write");
        // The question role may create Idea issues and nothing else. `idea:write`
        // is deliberately narrower than issue:write so it cannot file features
        // or edit any existing issue.
        const ideaWrite = (ctx.capabilities ?? []).includes("idea:write");
        const referenceWrite = params.name.startsWith("reference:") && referenceWriteCap;
        const mergeWrite = (() => {
          if (!params.name.startsWith("vcs:") || !issueWrite) return false;
          if (params.name !== "vcs:resolve") return true;
          const roots = ctx.allowedPaths;
          if (!roots || roots.length === 0) return true;
          const target = typeof params.args?.path === "string"
            ? params.args.path.replace(/\\/g, "/").replace(/^\.\//, "")
            : "";
          if (!target) return false;
          return roots.some((root) => target === root || target.startsWith(root.endsWith("/") ? root : `${root}/`));
        })();
        const issueCurate = ISSUE_WRITE_COMMANDS.includes(params.name);
        // Plan mode gates every command that can change something, before the
        // capability checks below: an unapproved plan means no mutation at
        // all, whichever role or write path would have allowed it.
        if (issueCurate || referenceWrite || mergeWrite || (spec && !spec.readonly)) {
          const planBlocked = ctx.planGate?.();
          if (planBlocked) return fail(planBlocked);
        }
        // Issue commands are checked before the generic mutation gate: issue
        // curation is not worktree mutation, so issue:write is enough even
        // when code:write (allowMutations) is absent. Docs deletion is
        // worktree mutation: only code:write holders (engineer) may do it.
        if (params.name === "issue:delete" && !issueWrite) {
          return fail(`issue:delete requires issue:write; architect role may call it`);
        }
        // Repo-root scripts are the operational surface, not gates (see the
        // gate:* refusal above). Only code:write holders (engineer, sudo)
        // may run them; read-only roles get this specific refusal instead
        // of the generic mutation gate below.
        if (params.name.startsWith("script:") && params.action === "run" && !codeWrite) {
          return fail(
            `${params.name} requires code:write; only the engineer and sudo roles may run repo scripts`,
          );
        }
        if (issueCurate && !issueWrite) {
          const kind = typeof params.args?.kind === "string" ? params.args.kind.toLowerCase() : "";
          const ideaOnlyCreate =
            params.name === "issue:create" && ideaWrite && (kind === "ideas" || kind === "idea");
          // Issue creation is architect-only (`issue:write`) — local or in
          // a mounted repo (mount:). There is deliberately no mount
          // exemption for mutating roles: an engineer that finds work
          // belonging to another repo does it (or enables it) with a
          // repo script it creates or runs, so the run's work is the
          // diff/output it produced here, not an issue filed elsewhere.
          // The architect path validates the mount (git repo with a
          // .machine_code tree) in the handler and never records a remote
          // write as a local curation change.
          if (!ideaOnlyCreate) {
            return fail(
              `${params.name} requires issue:write; architect role may call it, engineer role must not` +
                (ideaWrite ? " (this role may only create Idea issues)" : ""),
            );
          }
        }
        if (spec && !spec.readonly && ctx.allowMutations === false && !referenceWrite && !mergeWrite && !issueCurate) {
          return fail(
            `${params.name} mutates files; this role is read-only`,
          );
        }
        const result: CommandRunResult = await runCommand(
          params.name,
          params.args ?? {},
          {
            root: ctx.root,
            ...(ctx.repoRoot ? { repoRoot: ctx.repoRoot } : {}),
            commands: ctx.commands,
            processes: ctx.processes,
            ...(ctx.issuePath ? { issuePath: ctx.issuePath } : {}),
            ...(ctx.runDir ? { runDir: ctx.runDir } : {}),
            ...(ctx.scriptAllow ? { scriptAllow: ctx.scriptAllow } : {}),
            ...(ctx.recorder ? { recorder: ctx.recorder } : {}),
            ...(ctx.suspend ? { suspend: ctx.suspend } : {}),
            ...(ctx.canAsk !== undefined ? { canAsk: ctx.canAsk } : {}),
            signal,
            changedFiles: ctx.state
              ? () => {
                  const seen = new Set<string>();
                  const out: string[] = [];
                  for (const fact of ctx.state?.getState().facts ?? []) {
                    if (fact.kind !== "change" || fact.status !== "active") continue;
                    for (const ref of fact.refs ?? []) {
                      if (typeof ref.path === "string" && ref.path.length > 0 && !seen.has(ref.path)) {
                        seen.add(ref.path);
                        out.push(ref.path);
                      }
                    }
                  }
                  return out;
                }
              : undefined,
          },
          _id,
        );
        return result.isError ? fail(result.text) : ok(result.text);
      } catch (error) {
        return fail(error instanceof Error ? error.message : String(error));
      }
    },
  };
}

/* --------------------------------------------------------------------- ask */

const AskUnavailableParams = Type.Object({
  question: Type.String({ description: "The clarification needed." }),
});

function askUnavailable(): AgentTool<typeof AskUnavailableParams> {
  return {
    name: "ask",
    label: "ask",
    description: "Ask the user a clarifying question and wait for the answer.",
    parameters: AskUnavailableParams,
    async execute() {
      return fail("ask is not wired up in this run (no run context available)");
    },
  };
}

/* ----------------------------------------------------------------- artifact */

/* ------------------------------------------------------------------- skill */

const SkillUnavailableParams = Type.Object({
  action: Type.String({ description: "Skill operation." }),
});

function skillUnavailable(): AgentTool<typeof SkillUnavailableParams> {
  return {
    name: "skill",
    label: "skill",
    description: "On-demand skill bodies.",
    parameters: SkillUnavailableParams,
    async execute() {
      return fail("skill bodies are not available in this run (role lacks skill access)");
    },
  };
}

/* --------------------------------------------------------- finish */

function finishUnavailable(): AgentTool<typeof FinishParams> {
  return {
    name: "finish",
    label: "finish",
    description: "End the run.",
    parameters: FinishParams,
    async execute() {
      return fail("finish is not wired up in this run");
    },
  };
}




/* ------------------------------------------------------------------ all */

/* -------------------------------------------------------------- glob/grep */

const GlobParams = Type.Object({
  pattern: Type.String({
    description: "Glob pattern, e.g. src/**/*.ts, **/*.md, or src/tui/*.tsx.",
  }),
  path: Type.Optional(Type.String({ description: "Directory to search (default: worktree root)." })),
  limit: Type.Optional(Type.Number({ description: "Max paths (default 200)." })),
});

const GrepParams = Type.Object({
  pattern: Type.String({ description: "Regular expression to find in file contents." }),
  path: Type.Optional(Type.String({ description: "File or directory to search (default: worktree root)." })),
  glob: Type.Optional(Type.String({ description: "Only report files matching this glob, e.g. *.ts or src/**." })),
  ignoreCase: Type.Optional(Type.Boolean({ description: "Case-insensitive match (default false)." })),
  context: Type.Optional(Type.Number({ description: "Lines of context around each match (default 2)." })),
  limit: Type.Optional(Type.Number({ description: "Max matches (default 100)." })),
});

/** Weak models serialize absent optionals as null/"null"; drop them. */
function cleanOptionalArgs(args: unknown): unknown {
  if (!args || typeof args !== "object" || Array.isArray(args)) return args;
  const out = { ...(args as Record<string, unknown>) };
  let changed = false;
  for (const key of ["path", "glob", "context", "limit"]) {
    const value = out[key];
    if (value === null || value === undefined) {
      delete out[key];
      changed = true;
    } else if (typeof value === "string" && (value.trim() === "" || value.trim() === "null" || value.trim() === "undefined")) {
      delete out[key];
      changed = true;
    }
  }
  const ignoreCase = out.ignoreCase;
  if (ignoreCase === null || ignoreCase === undefined) {
    delete out.ignoreCase;
    changed = true;
  } else if (typeof ignoreCase === "string") {
    out.ignoreCase = ignoreCase.trim().toLowerCase() === "true";
    changed = true;
  }
  return changed ? out : args;
}

function globMatchers(pattern: string): RegExp[] {
  return expandGlobBraces(pattern).map((entry) => globToRegExp(entry));
}


interface GlobScope {
  scope: string;
  pattern: string;
  /** Repo-visible label for a file relative to `scope`. */
  display: (file: string) => string;
  mount: boolean;
}

function globScope(ctx: ToolContext, requestedPath: string, requestedPattern: string): GlobScope {
  const repoRoot = ctx.repoRoot ?? ctx.root;
  const pathMount = requestedPath ? parseMountPath(repoRoot, requestedPath) : null;
  if (pathMount) {
    return {
      scope: resolveWithin(pathMount.source, pathMount.sub || "."),
      pattern: requestedPattern,
      display: (file) => `${pathMount.label}/${file}`,
      mount: true,
    };
  }
  // A descriptor hands out the machine path; a caller that uses it directly
  // must not be treated as escaping the worktree.
  const absoluteMount = requestedPath && isAbsolute(requestedPath)
    ? mountPathFor(repoRoot, requestedPath)
    : null;
  if (absoluteMount) {
    return {
      scope: requestedPath,
      pattern: requestedPattern,
      display: (file) => `${absoluteMount.label}/${file}`,
      mount: true,
    };
  }
  // In a pattern the remainder after `external/<name>/` is the glob, not a
  // subpath, so only the mount name is consumed. `external/<name>.md` does not
  // match this form and stays an ordinary repo file.
  const patternMatch = /^external\/([A-Za-z0-9-]+)(?:\/([^]*))?$/.exec(requestedPattern);
  const patternMount = patternMatch
    ? getExternalMounts(repoRoot).mounts.find((m) => m.name === patternMatch[1] && m.isFolder)
    : undefined;
  if (patternMount) {
    const label = `external/${patternMount.name}`;
    return {
      scope: patternMount.source,
      pattern: requestedPattern,
      display: (file) => `${label}/${file}`,
      mount: true,
    };
  }
  const scope = requestedPath ? resolveFor(ctx, requestedPath) : ctx.root;
  return {
    scope,
    pattern: requestedPattern,
    display: (file) => toRelative(ctx.root, join(scope, file)),
    mount: false,
  };
}

export function globTool(ctx: ToolContext): AgentTool<typeof GlobParams> {
  return {
    name: "glob",
    label: "glob",
    description: "List file paths matching a glob. A declared readonly mount is searched as external/<mount>/<path>.",
    parameters: GlobParams,
    prepareArguments: (args) => cleanOptionalArgs(args) as Static<typeof GlobParams>,
    async execute(_id, params: Static<typeof GlobParams>) {
      try {
        const { scope, pattern, display, mount } = globScope(
          ctx,
          params.path?.trim() ?? "",
          params.pattern,
        );
        let scopeIsFile = false;
        try {
          scopeIsFile = statSync(scope).isFile();
        } catch {
          return fail(`no such path: ${params.path ?? "."}`);
        }
        const matchers = globMatchers(pattern);
        const limit = Math.max(1, Math.floor(params.limit ?? 200));
        if (scopeIsFile) {
          const rel = mount ? display("") : toRelative(ctx.root, scope);
          const shown = mount ? rel.replace(/\/$/, "") : rel;
          if (!mount && isSecretPath(rel)) return ok("no matches");
          return ok(
            matchers.some((matcher) => matcher.test(shown) || matcher.test(basename(scope)))
              ? shown
              : "no matches",
          );
        }
        const result = await runProc("rg", ["--files", ...excludeGlobs()], {
          cwd: scope,
          timeoutMs: 30_000,
        });
        if (result.outcome === "spawn-error") return fail(`configuration gap: ${result.spawnError}`);
        if (result.outcome === "timeout") return fail("rg timed out after 30s (process group killed)");
        if (result.code !== 0 && result.stdout.length === 0) {
          if (result.code === 1) return ok("no matches");
          return fail(`rg exited ${result.code}: ${result.stderr.trim() || "(no stderr)"}`);
        }
        const found = result.stdout
          .split("\n")
          .filter(Boolean)
          .filter((file) => {
            const shown = display(file);
            return matchers.some(
              (matcher) => matcher.test(file) || matcher.test(shown) || matcher.test(basename(file)),
            );
          })
          .map(display);
        const unique = [...new Set(found)].sort().slice(0, limit);
        if (unique.length === 0) {
          return ok(`no files match "${params.pattern}"`);
        }
        return ok(unique.length > 0 ? capText(unique.join("\n"), SEARCH_CAP_BYTES).text : `no files match "${params.pattern}"`);
      } catch (error) {
        return fail(error instanceof ToolError ? error.message : String(error));
      }
    },
  };
}

export function grepTool(ctx: ToolContext): AgentTool<typeof GrepParams> {
  return {
    name: "grep",
    label: "grep",
    description: "Search file contents by regex; returns path:line:text with context. A declared readonly mount is searched via path: external/<mount>/<path>.",
    parameters: GrepParams,
    prepareArguments: (args) => cleanOptionalArgs(args) as Static<typeof GrepParams>,
    async execute(_id, params: Static<typeof GrepParams>) {
      try {
        const repoRoot = ctx.repoRoot ?? ctx.root;
        const requestedPath = params.path?.trim() ?? "";
        const pathMount = requestedPath ? parseMountPath(repoRoot, requestedPath) : null;
        const absoluteMount = !pathMount && requestedPath && isAbsolute(requestedPath)
          ? mountPathFor(repoRoot, requestedPath)
          : null;
        const mountLabel = pathMount?.label ?? absoluteMount?.label;
        const scope = pathMount
          ? resolveWithin(pathMount.source, pathMount.sub || ".")
          : absoluteMount
            ? requestedPath
            : requestedPath
              ? resolveWithin(ctx.root, requestedPath)
              : ctx.root;
        let scopeIsFile = false;
        try {
          scopeIsFile = statSync(scope).isFile();
        } catch {
          return fail(`no such path: ${params.path ?? "."}`);
        }
        if (scopeIsFile && !mountLabel && isSecretPath(toRelative(ctx.root, scope))) return ok("no matches");
        const limit = Math.max(1, Math.floor(params.limit ?? 100));
        const context = Math.max(0, Math.floor(params.context ?? 2));
        const args = [
          "--line-number",
          "--with-filename",
          "--no-heading",
          "--color",
          "never",
          "--max-count",
          String(limit),
          "--context",
          String(context),
          ...(params.ignoreCase ? ["--ignore-case"] : []),
          ...excludeGlobs(),
          "--",
          params.pattern,
        ];
        if (mountLabel) args.push(scope);
        else if (scope !== ctx.root) args.push(toRelative(ctx.root, scope));
        const proc = await runProc("rg", args, { cwd: ctx.root, timeoutMs: 30_000 });
        if (proc.outcome === "spawn-error") return fail(`configuration gap: ${proc.spawnError}`);
        if (proc.outcome === "timeout") return fail("rg timed out after 30s (process group killed)");
        if (proc.code !== 0 && proc.stdout.length === 0) {
          if (proc.code === 1) {
            return ok(
              `no matches for "${params.pattern}"\n` +
                `[try ignoreCase: true, a shorter regex, or glob: "*.ts" to narrow the file set]`,
            );
          }
          return fail(`rg exited ${proc.code}: ${proc.stderr.trim() || "(no stderr)"}`);
        }
        let raw = proc.stdout.trimEnd();
        if (mountLabel) {
          // rg was handed the absolute mount path, so it prints absolute
          // results; re-label them the way the mount is addressed.
          raw = scopeIsFile
            ? raw.split(scope).join(mountLabel)
            : raw.split(scope + sep).join(mountLabel + "/");
        }
        if (params.glob) {
          const matchers = globMatchers(params.glob);
          raw = raw
            .split("\n")
            .filter((line) => {
              if (line === "--" || line.startsWith("[")) return true;
              const match = /^(.*?)(?::|-)\d+(?::|-)/.exec(line);
              if (!match) return true;
              const rel = match[1]!;
              return matchers.some((matcher) => matcher.test(rel) || matcher.test(basename(rel)));
            })
            .join("\n");
          if (!raw.trim()) return ok(`no matches for "${params.pattern}" in files matching "${params.glob}"`);
        }
        if (!raw) return ok("no matches");
        const capped = capText(raw, SEARCH_CAP_BYTES);
        let text = capped.text;
        // A broad pattern can fill the cap before the file that owns the
        // behavior appears. Name the files and their match counts first, so
        // the next call is scoped instead of another blind search.
        if (capped.truncated) {
          const counts = new Map<string, number>();
          for (const line of raw.split("\n")) {
            const match = /^([^:\n]+):\d+:/.exec(line);
            if (!match) continue;
            const file = match[1]!;
            counts.set(file, (counts.get(file) ?? 0) + 1);
          }
          const summary = [...counts.entries()]
            .sort((a, b) => b[1] - a[1])
            .slice(0, 12)
            .map(([file, count]) => `${file}(${count})`)
            .join(", ");
          text = `[grep truncated; matches by file: ${summary || "unknown"}]\n${text}`;
        }
        return ok(text || "no matches");
      } catch (error) {
        return fail(error instanceof ToolError ? error.message : String(error));
      }
    },
  };
}

export type CoreToolName =
  | "write"
  | "edit"
  | "map"
  | "glob"
  | "grep"
  | "command"
  | "context"
  | "inspect"
  | "ask"
  | "skill"
  | "runData"
  | "finish"
  | "webFetch";

export function coreTools(ctx: ToolContext, allowed: readonly CoreToolName[]): AgentTool[] {
  const all: Record<CoreToolName, AgentTool> = {
    write: writeTool(ctx),
    edit: editTool(ctx),
    map: mapTool(ctx),
    glob: globTool(ctx),
    grep: grepTool(ctx),
    command: commandTool(ctx),
    context: contextTool(ctx),
    inspect: inspectTool(ctx),
    ask: ctx.ask ? askTool(ctx.ask) : askUnavailable(),
    skill: ctx.skills ? skillTool(ctx.skills) : skillUnavailable(),
    runData: runDataTool(ctx),
    webFetch: webFetchTool(ctx),
    ...(ctx.finish
      ? { finish: finishTool({ onFinish: ctx.finish }) }
      : { finish: finishUnavailable() }),
  };
  // Prefer provider-side JSON-schema constrained sampling. Models that pass
  // tool-call tests in OpenCode are often much weaker without it: Beam Free is
  // one example. `prefer` makes unsupported providers fall back to plain
  // schemas instead of failing the run. Old machine overrides may still name
  // removed tools; skip them instead of crashing the run.
  return allowed.flatMap((name) => {
    const tool = (all as Record<string, AgentTool | undefined>)[name];
    return tool
      ? [{ ...tool, constrainedSampling: { type: "json_schema" as const, strict: "prefer" as const } }]
      : [];
  });
}
