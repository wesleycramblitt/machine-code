/**
 * machine_code — `inspect` tool: unified codebase retrieval.
 *
 * One call answers specifics or generic keywords. `query` accepts a file
 * path, a `path:start-end` anchor, a symbol name, or free text; the harness
 * routes it (path → file body, symbol → definition + callers + source,
 * otherwise ranked keyword search with dense per-file evidence) and returns
 * numbered, edit-ready excerpts with the match kind named per file. Paging
 * arguments (`offset`/`limit`/`around`, `symbol`, `detail`) scope file
 * bodies, so this tool also covers everything the old `read` did.
 *
 */
import { Type, type Static } from "typebox";
import type { AgentTool, AgentToolResult } from "@earendil-works/pi-agent-core";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, isAbsolute, join, resolve, sep } from "node:path";
import { allowlistUnderMount, capText, isBinaryFile, numberLinesCapped, resolveToolPath, resolveWithin } from "./safety.js";
import { trustedScriptPaths, trustedScriptSource } from "../scripts-config.js";
import { getExternalMounts, parseMountPath, type ExternalMount } from "../external/env.js";
import { buildRepoMap, nestedDefinitionRange, rangeAround, symbolRange, type MapFile, type RepoMap } from "../map/deterministic.js";
import { suggestTaskFilesFromMap, type SuggestedFile } from "../map/suggest.js";
import type { ToolContext } from "./index.js";

function ok(text: string): AgentToolResult<undefined> {
  return { content: [{ type: "text", text }], details: undefined };
}

function fail(text: string): AgentToolResult<undefined> {
  return { content: [{ type: "text", text }], details: undefined, isError: true };
}

const InspectParams = Type.Object({
  query: Type.Optional(Type.String({
    description: "What to find: file path, path:start[-end], symbol name, or free keywords. Required unless legacy target/name/path is used.",
  })),
  target: Type.Optional(Type.String({
    description:
      "Legacy mode hint: symbol | file | directory. Ignored when query is present; prefer query/symbol/path. There is no reference-store search here.",
  })),
  name: Type.Optional(Type.String({ description: "Legacy symbol name (translated to query)." })),
  path: Type.Optional(Type.String({ description: "Scope to a directory/file, or the file to read when query names a symbol." })),
  detail: Type.Optional(Type.String({
    enum: ["outline", "summary", "full"],
    description: "Result depth. outline: signatures only; summary (default): signatures + matched bodies; full: capped bodies.",
  })),
  symbol: Type.Optional(Type.String({ description: "Read one top-level symbol's block instead of the whole file." })),
  offset: Type.Optional(Type.Number({ description: "1-based first line of a file slice (default 1)." })),
  limit: Type.Optional(Type.Number({ description: "Max lines of a file slice. Omit for the per-call cap." })),
  around: Type.Optional(Type.Number({ description: "1-based line to center a ~40-line window on." })),
  regex: Type.Optional(Type.Boolean({ description: "Treat query as a raw regex over file contents (grep semantics)." })),
  glob: Type.Optional(Type.String({
    description: "Content-search filter: only files matching this glob (e.g. *.java, Workspace/java/**). Use it before a repo-wide regex.",
  })),
  /** Multiple file paths, symbol names, or path:line anchors to read in one call.
   * Each entry returns its own numbered result block. Use this instead of calling
   * inspect repeatedly for different files — one call instead of N. Regex and
   * keyword search are not supported in batch mode; use single `query` for those.
   */
  queries: Type.Optional(
    Type.Array(Type.String(), {
      description: "Multiple file paths, symbol names, or path:line anchors to read in one call.",
    }),
  ),
});

type Params = Static<typeof InspectParams>;

/** Weak models fill every optional field with the string "null". Drop them. */
function cleanInspectArgs(args: Record<string, unknown>): Record<string, unknown> {
  const NULLISH = /^(null|undefined|null undefined)$/;
  const out: Record<string, unknown> = {};
  let changed = false;
  for (const [key, value] of Object.entries(args)) {
    if (typeof value === "string" && NULLISH.test(value.trim())) { changed = true; continue; }
    out[key] = value;
  }
  // Also drop empty string on fields that are never meaningful when empty.
  if (typeof out.query === "string" && out.query.trim() === "") { delete out.query; changed = true; }
  if (typeof out.path === "string" && out.path.trim() === "") { delete out.path; changed = true; }
  if (typeof out.name === "string" && out.name.trim() === "") { delete out.name; changed = true; }
  if (typeof out.target === "string" && out.target.trim() === "") { delete out.target; changed = true; }
  if (typeof out.symbol === "string" && out.symbol.trim() === "") { delete out.symbol; changed = true; }
  if (typeof out.detail === "string" && out.detail.trim() === "") { delete out.detail; changed = true; }
  if (typeof out.glob === "string" && out.glob.trim() === "") { delete out.glob; changed = true; }
  // Weak models zero-fill every numeric field. Lines are 1-based and a
  // zero-line page is never what a read wants, so non-positive paging
  // values mean "no paging" — drop them. Without this, a bare file read
  // with offset:0/limit:0 returns one line and burns a turn re-reading.
  for (const field of ["offset", "limit", "around"] as const) {
    if (typeof out[field] === "number" && !(out[field] as number >= 1)) {
      delete out[field];
      changed = true;
    }
  }
  return changed ? out : args;
}

/** Legacy {target, name, path} → query form. New callers pass query directly. */
function legacyToQuery(params: Params): Params {
  if (params.query && params.query.trim()) return params;
  const target = (params.target ?? "").trim();
  const name = (params.name ?? "").trim();
  const path = (params.path ?? "").trim();
  if (target === "symbol" && name) {
    return { ...params, query: name, path: undefined };
  }
  if ((target === "file" || target === "directory") && path) {
    return { ...params, query: path, path: undefined };
  }
  if (!target && (name || path)) {
    return { ...params, query: (name || path) as string };
  }
  return params;
}

/** Split `path:start-end` / `path:line` anchors. Null when not an anchor. */
function parseAnchor(query: string): { path: string; start?: number; end?: number } | null {
  const match = /^(.*?):(\d+)(?:-(\d+))?$/.exec(query.trim());
  if (!match) return null;
  const start = Number(match[2]);
  const end = match[3] !== undefined ? Number(match[3]) : start;
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 1 || end < start) return null;
  return { path: match[1]!, start, end };
}

/** Sudo can read any absolute path; other roles stay inside the worktree. */
function inspectResolve(ctx: ToolContext, path: string): string {
  return resolveToolPath(ctx.root, path, ctx.capabilities);
}

function isFileOnDisk(root: string, query: string, unbounded = false): boolean {
  try {
    return statSync(unbounded && isAbsolute(query) ? resolve(query) : resolveWithin(root, query)).isFile();
  } catch {
    return false;
  }
}

/**
 * External-mount read allowlist (deny-by-default). Returns the admitted
 * absolute path — and the display label `rel` — when the caller path is an
 * `external:<name>` marker or an absolute path that realpaths onto (or under)
 * one of the currently listed mount sources. Returns null for anything else:
 * a repo-relative path, an unknown marker, an absolute path outside the
 * allowlist, or a repo with no mounts. The allowlist is re-derived from
 * `mounts.toml` on every call; nothing is cached here, so a mount
 * removed after launch stops resolving immediately.
 */
/** Cache of (repo root + mount name) -> source. The root is part of the key:
 * the same mount name in two repos must never resolve to the other's path. */
const externalSourceCache = new Map<string, string>();

function resolveExternalRead(root: string, rel: string): { abs: string; rel: string } | null {
  // `external:<name>` marker, optionally with a `/path` under a folder mount's
  // source. A bare marker admits the mount source itself; a suffixed path is a
  // per-file allowlist entry admitted only when it names an existing file under
  // the source and stays inside it. Anything else — an unknown marker, an
  // escaping subpath, a file absent from the mount — is refused.
  //
  // The natural `external/<name>/<path>` spelling is accepted too, but only
  // when it names a declared mount, so an ordinary repo path keeps its
  // normal read behavior.
  let markerRel = rel;
  if (!rel.startsWith("external:")) {
    const slash = parseMountPath(root, rel);
    if (slash) markerRel = `external:${slash.name}${slash.sub ? `/${slash.sub}` : ""}`;
  }
  const marker = /^external:([A-Za-z0-9-]+)(?:\/([^]*))?$/.exec(markerRel);
  if (marker) {
    // Regex guarantees the first capture group (the mount name) exists.
    const name = marker[1]!;
    const sub = marker[2];
    const cacheKey = `${root}\0${name}`;
    let source = externalSourceCache.get(cacheKey);
    if (source === undefined) {
      source = getExternalMounts(root).mounts.find((m) => m.name === name)?.source;
      if (source === undefined) return null; // unknown marker
      externalSourceCache.set(cacheKey, source);
    }
    let isDir = false;
    try {
      isDir = statSync(source).isDirectory();
    } catch {
      isDir = false;
    }
    // File mount: admit only the bare marker (the file itself), never a path.
    if (!isDir) {
      return sub === undefined ? { abs: source, rel: source } : null;
    }
    if (sub === undefined) return { abs: source, rel: source };
    // Folder mount: the whole tree is readable, so admit any existing file
    // that stays under the source. Containment is a path check, not a walk of
    // the tree: large mounts must not be indexed just to read one file.
    const joined = resolve(source, sub);
    if (joined !== source && !joined.startsWith(source + sep)) return null;
    try {
      if (!statSync(joined).isFile()) return null;
    } catch {
      return null;
    }
    return { abs: joined, rel: joined };
  }
  // Otherwise delegate: absolute paths and repo-relative reads go through the
  // shared allowlist (deny-by-default). The admitted path doubles as the read.
  const admitted = allowlistUnderMount(root, rel);
  if (!admitted.ok) return null;
  return { abs: admitted.rel, rel };
}

/**
 * Trusted-script read allowlist. The repo already trusts the scripts in
 * allowed_scripts.toml enough to execute them, so agents may read them too,
 * even when they live outside the repo and outside every mount:
 * `script:<name>` names one, and an absolute path that realpaths onto a
 * trusted script file is admitted. Returns the absolute file path, or the
 * inline command text for command entries. Null for anything else.
 */
function resolveScriptRead(
  repoRoot: string,
  rel: string,
): { abs: string; rel: string; command?: string } | null {
  const marker = /^script:([a-z0-9][a-z0-9._-]*)$/i.exec(rel.trim());
  if (marker) {
    const source = trustedScriptSource(repoRoot, marker[1]!);
    if (!source) return null;
    if (source.command !== undefined) return { abs: "", rel: `script:${source.name}`, command: source.command };
    return { abs: source.abs!, rel: source.abs! };
  }
  if (!isAbsolute(rel)) return null;
  let target: string;
  try {
    target = realpathSync(rel);
  } catch {
    return null;
  }
  const hit = trustedScriptPaths(repoRoot).find((path) => path === target);
  return hit ? { abs: hit, rel: hit } : null;
}

/** A bare folder mount is metadata, not a file to read. */
function renderMountInfo(mount: ExternalMount): string {
  const lines = [`<mount name="external/${mount.name}" source="${mount.source}">`];
  if (mount.description) lines.push(mount.description);
  lines.push(`Read files as external/${mount.name}/<path> or the source path.`);
  lines.push("</mount>");
  return lines.join("\n");
}

function fileSlice(
  source: string,
  params: { symbol?: string; offset?: number; limit?: number; around?: number },
  file: MapFile | null,
  capBytes: number,
): { header: string; text: string; start: number; end: number } | { error: string } {
  const lines = source.split("\n");
  const total = lines.length;
  let start = 1;
  let end = total;
  let label = "";
  if (params.symbol) {
    const range = (file ? symbolRange(file, params.symbol) : null) ?? nestedDefinitionRange(lines, params.symbol);
    if (!range) return { error: `symbol "${params.symbol}" not found in this file` };
    start = range.start;
    end = range.end;
    label = ` (${params.symbol})`;
  } else if (params.around != null && Number.isFinite(params.around) && params.around > 0) {
    start = Math.max(1, Math.floor(params.around) - 20);
    end = Math.min(total, start + 40);
    label = ` (around ${Math.floor(params.around)})`;
  } else if (params.offset != null || params.limit != null) {
    start = Math.max(1, Math.floor(params.offset ?? 1));
    end = Math.min(total, start + Math.max(1, Math.floor(params.limit ?? total)) - 1);
  }
  const page = numberLinesCapped(lines, start, Math.max(1, end - start + 1), capBytes);
  return {
    header: `${start}-${start + page.delivered - 1} of ${total} lines${label}`,
    text: page.text,
    start,
    end: start + page.delivered - 1,
  };
}

/** Try to locate a symbol via LSP. Returns formatted lines or null. */
async function lspSymbolLookup(
  root: string,
  name: string,
  processes: import("../processes/supervisor.js").ProcessSupervisor | undefined,
): Promise<string[] | null> {
  if (!processes) return null;
  try {
    const { lspClientFor, serverAvailable, formatSymbols } = await import("../lsp/index.js");
    for (const lang of ["typescript", "javascript", "python", "rust", "go", "csharp", "java"]) {
      if (!serverAvailable(lang)) continue;
      const client = lspClientFor(root, lang, processes);
      if (!client) continue;
      const symbols = await client.workspaceSymbols(name);
      if (!symbols || symbols.length === 0) continue;
      const exact = symbols.filter((s: { name?: string }) => (s.name ?? "") === name);
      const matched = exact.length > 0 ? exact : symbols.slice(0, 64);
      const lines = formatSymbols(matched);
      if (lines.length > 0) return [`symbol: ${name} (LSP)`, ...lines];
    }
  } catch {
    // fall through to map
  }
  return null;
}

/** Ranked keyword fallback: symbol-substring + path-substring + ranker. */
function fuzzyFiles(map: RepoMap, query: string, scope?: string): SuggestedFile[] {
  const q = query.toLowerCase();
  const inScope = (p: string): boolean => !scope || p === scope || p.startsWith(`${scope}/`);
  const ranked = suggestTaskFilesFromMap(map, query, map.files.length);
  const rankByPath = new Map(ranked.map((entry) => [entry.path, entry]));
  const out: SuggestedFile[] = [];
  const seen = new Set<string>();
  const push = (entry: SuggestedFile): void => {
    if (seen.has(entry.path) || !inScope(entry.path)) return;
    seen.add(entry.path);
    out.push(entry);
  };
  // Exact symbol names first — decisive, never outranked by prose.
  for (const file of map.files) {
    if (!inScope(file.path)) continue;
    const hit = file.symbols.find((symbol) => symbol.name.toLowerCase() === q);
    if (hit) {
      const rankedEntry = rankByPath.get(file.path);
      push({
        path: file.path,
        reason: `${hit.name} symbol`,
        score: 1_000_000,
        matched: [hit.name],
        keywords: [query],
        symbolVia: { [hit.name]: [query] },
      });
      void rankedEntry;
    }
  }
  // Basename / path substring next.
  const base = basename(query).toLowerCase();
  for (const file of map.files) {
    if (seen.has(file.path) || !inScope(file.path)) continue;
    const fileBase = (file.path.split("/").pop() ?? "").toLowerCase();
    if ((base.length >= 3 && fileBase.includes(base)) || file.path.toLowerCase().includes(q)) {
      const rankedEntry = rankByPath.get(file.path);
      push({
        path: file.path,
        reason: rankedEntry?.reason ?? "path match",
        score: 500_000,
        matched: rankedEntry?.matched ?? [query],
        keywords: rankedEntry?.keywords ?? [query],
        symbolVia: rankedEntry?.symbolVia ?? {},
      });
    }
    if (out.length >= 32) break;
  }
  // Ranker evidence fills the rest.
  for (const entry of ranked) {
    if (out.length >= 24) break;
    push(entry);
  }
  return out.slice(0, 24);
}

const FIND_BYTES_CAP = 128 * 1024;
/** Above this, a regex result becomes a scoped summary instead of a dump. */
const REGEX_SUMMARY_CHARS = 32_000;
const REGEX_SAMPLE_CHARS = 12_000;

function fileExtension(file: string): string {
  const base = file.slice(file.lastIndexOf("/") + 1);
  const dot = base.lastIndexOf(".");
  return dot > 0 ? base.slice(dot) : "(no ext)";
}

/** Extensions that are source code, not docs or generated data. */
const SOURCE_EXTS = new Set([
  ".c", ".cc", ".clj", ".cpp", ".cs", ".cxx", ".dart", ".elm", ".erl", ".ex", ".exs",
  ".f", ".f90", ".for", ".fs", ".fsx", ".go", ".groovy", ".gs", ".h", ".hh", ".hpp",
  ".hs", ".java", ".jl", ".js", ".jsx", ".kt", ".kts", ".lua", ".m", ".ml", ".mm",
  ".mjs", ".cjs", ".nim", ".php", ".pl", ".ps1", ".py", ".r", ".rb", ".rs", ".scala",
  ".sh", ".bash", ".sql", ".swift", ".ts", ".tsx", ".vb", ".zig",
]);

/** Common top-level container directories; the useful area is their child. */
const CONTAINER_DIRS = new Set([
  "Workspace", "workspace", "src", "apps", "packages", "modules", "libs", "lib", "services",
]);

function fileArea(file: string): string {
  const parts = file.split("/");
  return CONTAINER_DIRS.has(parts[0] ?? "") && parts.length >= 2
    ? `${parts[0]}/${parts[1]}`
    : (parts[0] ?? ".");
}

/** The language the project is mostly written in, from the repo map. Used to
 * prefer a code glob over API-doc noise when a search is too broad. */
function dominantSourceExtension(files: ReadonlyArray<{ path: string }>): string | undefined {
  const counts = new Map<string, number>();
  for (const file of files) {
    const ext = fileExtension(file.path);
    if (!SOURCE_EXTS.has(ext)) continue;
    counts.set(ext, (counts.get(ext) ?? 0) + 1);
  }
  const top = [...counts.entries()].sort((a, b) => b[1] - a[1])[0];
  return top && top[1] >= 5 ? top[0] : undefined;
}

/**
 * A broad regex over a large repo is a scoping failure, not an answer. Return
 * where the matches actually live and the path/glob that would narrow them,
 * with a small sample, instead of 64k+ chars of raw lines.
 */
function summarizeBroadRegex(
  query: string,
  text: string,
  glob: string | undefined,
  projectExt: string | undefined,
  scope: string | undefined,
): string {
  const paths = new Set<string>();
  const sample: string[] = [];
  for (const line of text.split("\n")) {
    const match = /^(.+?)(?::|-)\d+(?::|-)/.exec(line);
    if (!match) continue;
    paths.add(match[1]!);
    if (sample.length < 60) sample.push(line);
  }
  const dirs = new Map<string, number>();
  const areas = new Map<string, number>();
  const exts = new Map<string, number>();
  for (const file of paths) {
    const slash = file.lastIndexOf("/");
    const dir = slash >= 0 ? file.slice(0, slash) : ".";
    dirs.set(dir, (dirs.get(dir) ?? 0) + 1);
    const area = fileArea(file);
    areas.set(area, (areas.get(area) ?? 0) + 1);
    const ext = fileExtension(file);
    exts.set(ext, (exts.get(ext) ?? 0) + 1);
  }
  const top = (counts: Map<string, number>, n: number): Array<[string, number]> =>
    [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, n);
  const topDirs = top(dirs, 6);
  const topAreas = top(areas, 6);
  const codeExts = [...exts.entries()]
    .filter(([ext]) => SOURCE_EXTS.has(ext))
    .sort((a, b) => b[1] - a[1])
    .slice(0, 8);
  const otherExts = [...exts.entries()]
    .filter(([ext]) => !SOURCE_EXTS.has(ext))
    .sort((a, b) => b[1] - a[1])
    .slice(0, 6);
  const hints: string[] = [];
  const bestArea = topAreas[0];
  const areaDominates = !!bestArea && bestArea[1] >= Math.max(5, Math.ceil(paths.size * 0.3));
  const current = scope?.replace(/\/+$/, "");
  // Never suggest a path that is the current scope or a parent of it: the
  // caller already searched there.
  const areaIsCurrent = !!current && (current === bestArea?.[0] || current.startsWith(`${bestArea?.[0]}/`));
  if (areaDominates && !areaIsCurrent) {
    hints.push(`path:"${bestArea![0]}"`);
  }
  // Prefer the source language used inside the dominant area: the matches may
  // be mostly .html docs, but `Workspace/java/...` should suggest *.java.
  // Only suggest a glob the caller did not already set.
  if (!glob) {
    let hintExt: [string, number] | undefined;
    let areaHasSource = false;
    if (areaDominates) {
      const inArea = new Map<string, number>();
      for (const file of paths) {
        if (fileArea(file) !== bestArea![0]) continue;
        const ext = fileExtension(file);
        if (SOURCE_EXTS.has(ext)) inArea.set(ext, (inArea.get(ext) ?? 0) + 1);
      }
      hintExt = top(inArea, 1)[0];
      areaHasSource = hintExt !== undefined;
    }
    // No source language in the dominant area (e.g. it is all docs): fall back
    // to the project's main language. If the area has a plausible source
    // language, trust it and do not steer toward an unrelated main language.
    if (!hintExt && !areaHasSource && projectExt && (exts.get(projectExt) ?? 0) >= 3) {
      hintExt = [projectExt, exts.get(projectExt) ?? 0];
    }
    if (!hintExt && !areaHasSource) {
      const best = top(codeExts.length > 0 ? new Map(codeExts) : exts, 1)[0];
      if (best && best[1] >= Math.max(3, Math.ceil(paths.size * 0.4))) hintExt = best;
    }
    if (hintExt && hintExt[0] !== "(no ext)" && hintExt[1] >= 3) {
      hints.push(`glob:"*${hintExt[0]}"`);
    }
  }
  return [
    `<inspect query="${query}" mode="find" match="regex" truncated="true">`,
    `too broad: ${paths.size} files matched. Use the issue's full phrase, and narrow with path or glob, then retry.`,
    ...(hints.length > 0 ? [`try: ${hints.join(" or ")}`] : []),
    "top areas:",
    ...topAreas.map(([area, count]) => `  ${count}  ${area}`),
    "top folders:",
    ...topDirs.map(([dir, count]) => `  ${count}  ${dir}`),
    ...(codeExts.length > 0
      ? [`code extensions: ${codeExts.map(([ext, count]) => `${ext} ${count}`).join(", ")}`]
      : []),
    `other extensions: ${otherExts.map(([ext, count]) => `${ext} ${count}`).join(", ") || "(none)"}`,
    "sample matches:",
    capText(sample.join("\n"), REGEX_SAMPLE_CHARS).text,
    "</inspect>",
  ].join("\n");
}

export function inspectTool(ctx: ToolContext): AgentTool<typeof InspectParams> {
  return {
    name: "inspect",
    label: "inspect",
    description:
      "Find and read code in one call: pass a file path, path:line range, symbol name, or free keywords. " +
      "Returns numbered, edit-ready excerpts with the match kind (symbol | path | keyword | content) named per file. " +
      "Keyword search falls back to file-content search when no symbol or path matches. " +
      "Use detail=outline for signatures, summary (default) for matched bodies, full for capped bodies; " +
      "offset/limit/around/symbol page a file. This replaces read and search — do not page with offset unless paging. " +
      "A declared readonly mount is read as external/<mount>/<path>; query external lists them with their sources. " +
      "A script trusted in .machine_code/allowed_scripts.toml is read as script:<name> (or its absolute path), even outside the repo. " +
      "On a large repo scope a regex with glob or path; a broad result returns the folders and the glob to retry with. " +
      "Batch: pass `queries` (an array of file paths) to read several files in one call.",
    parameters: InspectParams,
    prepareArguments: (args) => legacyToQuery(cleanInspectArgs(args as Record<string, unknown>) as Params) as Static<typeof InspectParams>,
    async execute(_id, raw: Static<typeof InspectParams>) {
      const params = legacyToQuery(cleanInspectArgs(raw as Record<string, unknown>) as Params);
      if ((params.target ?? "").trim() === "references") {
        return fail(
          "inspect does not search the reference store. Use `command {action:'run', name:'reference:find', args:{query}}` for references, or pass a file path/symbol to inspect.",
        );
      }
      // Batch mode: read multiple files/symbols in one call instead of N calls.
      const queries = params.queries;
      if (queries && queries.length > 0) {
        const results: string[] = [];
        for (const q of queries) {
          const queryRel = q.trim();
          try {
            const abs = inspectResolve(ctx, queryRel);
            if (!existsSync(abs)) {
              results.push(`<inspect query="${q}" mode="error">\nfile not found: ${queryRel}\n</inspect>`);
              continue;
            }
            if (statSync(abs).isDirectory()) {
              results.push(`<inspect query="${q}" mode="error">\nfolder, not a file: ${queryRel}\n</inspect>`);
              continue;
            }
            if (isBinaryFile(abs)) {
              results.push(`<inspect query="${q}" mode="error">\nrefusing to read binary file: ${queryRel}\n</inspect>`);
              continue;
            }
            const source = readFileSync(abs, "utf8");
            const lines = source.split("\n");
            const text = numberLinesCapped(lines, 1, lines.length, Number.MAX_SAFE_INTEGER).text;
            results.push(`<inspect query="${q}" mode="file" match="path">\n### ${queryRel}: 1-${lines.length} of ${lines.length} lines\n${text}\n</inspect>`);
          } catch (error) {
            results.push(`<inspect query="${q}" mode="error">\n${error instanceof Error ? error.message : String(error)}\n</inspect>`);
          }
        }
        return ok(results.join("\n\n"));
      }
      const query = (params.query ?? "").trim();
      if (!query) {
        return fail(
          'inspect requires query: a file path, path:line, symbol name, or keywords. Example: {"query": "approveIssue"} or {"query": "src/tasks/issue.ts:83-116"}.',
        );
      }
      const detail = params.detail ?? "summary";
      if (detail !== "outline" && detail !== "summary" && detail !== "full") {
        return fail(`unknown detail "${params.detail}". Use outline | summary | full.`);
      }
      const scope = params.path?.trim() || undefined;
      if (scope) {
        try {
          const abs = inspectResolve(ctx, scope);
          void abs;
        } catch (error) {
          return fail(error instanceof Error ? error.message : String(error));
        }
      }

      // Discovery: the mount table is what turns `external/<name>` from an
      // unknown path into a readable one. A bare mount returns its source and
      // top-level entries instead of failing as a folder read.
      const repoRoot = ctx.repoRoot ?? ctx.root;
      if (query === "external" || query === "external/") {
        const { mounts, warnings } = getExternalMounts(repoRoot);
        if (mounts.length > 0) {
          const lines = [`<mounts root="${repoRoot}">`];
          for (const mount of mounts) {
            lines.push(
              `external/${mount.name} -> ${mount.source}${mount.description ? `  ${mount.description}` : ""}`,
            );
          }
          for (const warning of warnings) lines.push(`warning: ${warning}`);
          lines.push("Read a mount as external/<name>/<path>.");
          lines.push("</mounts>");
          return ok(lines.join("\n"));
        }
      }
      const bareColon = /^external:([A-Za-z0-9-]+)$/.exec(query);
      const bareSlash = parseMountPath(repoRoot, query);
      const bareName = bareColon?.[1] ?? (bareSlash && !bareSlash.sub ? bareSlash.name : undefined);
      if (bareName) {
        const mount = getExternalMounts(repoRoot).mounts.find((m) => m.name === bareName);
        if (mount?.isFolder) return ok(renderMountInfo(mount));
      }

      try {
        const built = await buildRepoMap(ctx.root);
        const map = built.map;
        const byPath = new Map(map.files.map((file) => [file.path, file]));

        // Mode 1 — regex over contents (explicit opt-in, grep semantics).
        if (params.regex === true) {
          const { runProc } = await import("../proc.js");
          const { excludeGlobs } = await import("./safety.js");
          const glob = params.glob?.trim() || undefined;
          const args = ["--line-number", "--with-filename", "--no-heading", "--color", "never",
            "--max-count", "60", "--context", "2", ...excludeGlobs()];
          if (glob) args.push("--glob", glob);
          args.push("--", query);
          if (scope) args.push(scope);
          const result = await runProc("rg", args, { cwd: ctx.root, timeoutMs: 30_000 });
          if (result.outcome !== "exit") {
            return fail(`regex search failed: ${result.spawnError ?? `exit ${result.code ?? "?"}`}`);
          }
          if (result.code !== 0 && !result.stdout) {
            // rg exit 1 without output = no matches. Return "no matches" instead of failing.
            const envelope = `<inspect query="${query}" mode="find" match="regex">\nno matches\n</inspect>`;
                        return ok(envelope);
          }
          // A broad regex over a large repo can return megabytes. One tool
          // result must never consume the whole prompt, or the next request
          // exceeds the model window (observed: "MAR" over 37k files returned
          // 4.2 MB). A result this large is a scoping failure: name the
          // folders/extensions and the path/glob that would narrow it.
          const text = result.stdout.trimEnd() || "no matches";
          if (text.length > REGEX_SUMMARY_CHARS) {
            return ok(summarizeBroadRegex(query, text, glob, dominantSourceExtension(map.files), scope));
          }
          const capped = capText(text, FIND_BYTES_CAP);
          const envelope = `<inspect query="${query}" mode="find" match="regex">\n${capped.text}\n</inspect>`;
          return ok(envelope);
        }

        // Mode 2 — anchored slice or whole file (this is the read path).
        const anchor = parseAnchor(query);
        const anchorBase = anchor ? anchor.path : query;
        const queryRel = anchorBase;
        // The sudo role is unbounded: an absolute path is a direct read, not
        // an escape. Keep the mount/script allowlist logic for everyone else.
        const unbounded = ctx.capabilities?.includes("sudo:exec") === true && isAbsolute(queryRel);
        const queryIsFile = !anchor && isFileOnDisk(ctx.root, queryRel, unbounded);
        // External mounts are not in-repo files, so detect them separately:
        // an `external:<name>` marker or an absolute path that realpaths onto a
        // listed mount source is admitted here (deny-by-default, allowlist
        // re-derived from mounts.toml on every call).
        // Mount config is repo configuration and may be uncommitted
        // in the main checkout. The run worktree only has committed/tracked
        // files, so resolve mounts from `repoRoot`, not the worktree root.
        const externalRead = !queryIsFile
          ? resolveExternalRead(ctx.repoRoot ?? ctx.root, queryRel)
          : null;
        // Trusted scripts are readable even outside the repo: allowed_scripts.toml
        // already trusts them for execution. `script:<name>` names one; an
        // absolute path is admitted only when it is exactly such a file.
        const scriptRead = !queryIsFile && !externalRead
          ? resolveScriptRead(ctx.repoRoot ?? ctx.root, queryRel)
          : null;
        if (/^script:/.test(queryRel) && !scriptRead && !queryIsFile) {
          return fail(
            `unknown script ${queryRel}: only scripts trusted in .machine_code/allowed_scripts.toml can be read`,
          );
        }
        // An absolute path outside the repo is only ever a valid read when it
        // is an admitted mount or trusted script. Anything else — an unlisted
        // absolute path, an unknown external marker — is an escape and is
        // refused with the same clear error resolveWithin would have produced,
        // instead of leaking into search modes.
        if (!unbounded && (isAbsolute(queryRel) || /^external:/.test(queryRel)) && !externalRead && !scriptRead && !queryIsFile) {
          return fail(`path escapes the worktree: ${queryRel}`);
        }
        if (scriptRead?.command !== undefined) {
          return ok(
            `<inspect query="${query}" mode="script" match="command">\n` +
              `### ${scriptRead.rel} (inline command from allowed_scripts.toml)\n` +
              `${scriptRead.command}\n</inspect>`,
          );
        }
        if (anchor || queryIsFile || externalRead || scriptRead) {
          // A script read shows its real location, so the agent learns where
          // the trusted file lives; everything else keeps the query label.
          const rel = scriptRead ? scriptRead.rel : queryRel;
          let abs: string;
          // An admitted external or script read carries its own absolute
          // source. Use it directly: `external:<name>` markers are not in-repo
          // paths (so resolveWithin's textual in-root check passes them through
          // to a nonexistent `external:name` file), and an admitted absolute
          // path crosses into the mount. For everything else, resolveWithin
          // governs and its escape refusal is returned untouched.
          if (externalRead) {
            abs = externalRead.abs;
          } else if (scriptRead) {
            abs = scriptRead.abs;
          } else {
            try {
              abs = unbounded ? resolve(rel) : resolveWithin(ctx.root, rel);
            } catch (error) {
              return fail(error instanceof Error ? error.message : String(error));
            }
          }
          if (!existsSync(abs)) return fail(`file not found: ${rel}`);
          try {
            if (statSync(abs).isDirectory()) return fail(`folder, not a file: ${rel}`);
          } catch {
            return fail(`file not found: ${rel}`);
          }
          if (isBinaryFile(abs)) return fail(`refusing to read binary file: ${rel}`);
          const source = readFileSync(abs, "utf8");
          const file = byPath.get(rel) ?? null;
          if (detail === "outline") {
            const lines: string[] = [`path: ${rel} [match: path]`, `lines: ${source.split("\n").length}`];
            for (const symbol of file?.symbols ?? []) lines.push(`  ${symbol.kind} ${symbol.name} (${symbol.line}-${symbol.end})`);
            if (lines.length === 2) lines.push("(no symbols indexed; use detail=full to read the body)");
            const envelope = `<inspect query="${query}" mode="file" match="path">\n${lines.join("\n")}\n</inspect>`;
                        return ok(envelope);
          }
          // Deterministic fit: whole-file reads over the run's per-read
          // budget come back as the outline instead. The harness decides
          // fit; the model decides comprehension. Same shape as an outline
          // call plus the redirect, so no turn is wasted re-asking.
          const wantsWholeFile =
            !anchor && params.symbol == null && params.offset == null && params.limit == null && params.around == null;
          if (wantsWholeFile && ctx.maxWholeFileChars != null && Buffer.byteLength(source, "utf8") > ctx.maxWholeFileChars) {
            const lines: string[] = [`path: ${rel} [match: path]`, `lines: ${source.split("\n").length}`];
            for (const symbol of file?.symbols ?? []) lines.push(`  ${symbol.kind} ${symbol.name} (${symbol.line}-${symbol.end})`);
            if (lines.length === 2) lines.push("(no symbols indexed; read a path:START-END slice instead)");
            lines.push(`[whole file exceeds the run's per-read budget; use an outline symbol, a symbol body, or a path:START-END slice]`);
            const envelope = `<inspect query="${query}" mode="file" match="path">\n${lines.join("\n")}\n</inspect>`;
            return ok(envelope);
          }
          let slice: { header: string; text: string; start: number; end: number } | { error: string };
          if (anchor && anchor.start !== undefined && anchor.end !== undefined) {
            const aStart = anchor.start;
            const aEnd = anchor.end;
            const lines = source.split("\n");
            const page = numberLinesCapped(lines, aStart, aEnd - aStart + 1, Number.MAX_SAFE_INTEGER);
            slice = { header: `${aStart}-${aStart + page.delivered - 1} of ${lines.length} lines`, text: page.text, start: aStart, end: aStart + page.delivered - 1 };
          } else {
            slice = fileSlice(source, { symbol: params.symbol, offset: params.offset, limit: params.limit, around: params.around }, file, Number.MAX_SAFE_INTEGER);
          }
          if ("error" in slice) return fail(`${slice.error}. Use detail=outline to list symbols first.`);
          const envelope = `<inspect query="${query}" mode="${scriptRead ? "script" : "file"}" match="${scriptRead ? "trusted-script" : "path"}">\n### ${rel}: ${slice.header}\n${slice.text}\n</inspect>`;
          return ok(envelope);
        }

        // Mode 3 — glob pattern: query contains glob characters.
        const GLOB_RE = /[*?{}\[\]]/;
        if (!anchor && !queryIsFile && GLOB_RE.test(query) && query.length >= 3) {
          const { runProc } = await import("../proc.js");
          const { excludeGlobs, globToRegExp, expandGlobBraces } = await import("./safety.js");
          const matchers = expandGlobBraces(query).map((g) => globToRegExp(g));
          const rgResult = await runProc("rg", ["--files", ...excludeGlobs()], { cwd: ctx.root, timeoutMs: 30_000 });
          if (rgResult.outcome === "exit" && (rgResult.code === 0 || rgResult.code === 1)) {
            const allFiles = rgResult.stdout.trim().split("\n").filter(Boolean);
            const matched = allFiles.filter((file) => matchers.some((m) => m.test(file)));
            const text = matched.length > 0 ? matched.join("\n") : `no files match "${query}"`;
            const envelope = `<inspect query="${query}" mode="find" match="path">\n${text}\n</inspect>`;
                        return ok(envelope);
          }
        }

        // Mode 4 — directory listing, by query or by path scope. Only when
        // no search is being asked: a query alongside a directory scope
        // (e.g. a keyword with path:"src") is a scoped search, not a
        // listing request — the model hedges with broad scopes meaning
        // "the repo". Those fall through to symbol/keyword search with the
        // scope applied.
        const dirCandidate = scope ?? (!queryIsFile && !anchor ? query : undefined);
        if (dirCandidate && (query === dirCandidate || !scope)) {
          try {
            if (statSync(resolveWithin(ctx.root, dirCandidate)).isDirectory() && map.files.every((f) => f.path !== query)) {
              const shown = scope ?? dirCandidate;
              const prefix = shown.endsWith("/") ? shown : `${shown}/`;
              const children = map.files.filter((f) => f.path.startsWith(prefix) && !f.path.slice(prefix.length).includes("/")).sort((a, b) => a.path.localeCompare(b.path));
              const dirs = new Set<string>();
              for (const f of map.files) {
                if (!f.path.startsWith(prefix)) continue;
                const rest = f.path.slice(prefix.length);
                const slash = rest.indexOf("/");
                if (slash >= 0) dirs.add(rest.slice(0, slash));
              }
              const lines = [`directory: ${shown} [match: path]`, `subdirectories: ${[...dirs].sort().join(", ") || "(none)"}`];
              for (const child of children.slice(0, 200)) lines.push(`  ${child.path} (${child.symbols.length} symbols, ${child.lines} lines)`);
              // If path was specified but the query was NOT a path/directory (e.g. {query: "someKeyword", path: "src"}),
              // the user likely wanted content search — guide them.
              const keywordHint = !scope && query !== shown
                ? `\n(To search file contents for "${query}", omit path or use path: "src/specific-file.ts". path: "src" with a keyword lists the directory.)`
                : "";
              const envelope = `<inspect query="${query}" mode="directory" match="path">\n${lines.join("\n")}${keywordHint}\n</inspect>`;
                            return ok(envelope);
            }
          } catch {
            // not a directory — fall through to symbol/find
          }
        }

        // Mode 4 — exact symbol (definition + callers + source).
        const lspResult = await lspSymbolLookup(ctx.root, query.split(".").pop()!, ctx.processes);
        const defFile = map.files.find((f) => f.symbols.some((s) => s.name === query));
        if (lspResult || defFile) {
          const lines: string[] = lspResult ?? [];
          let body = "";
          if (defFile) {
            const abs = join(ctx.root, defFile.path);
            if (existsSync(abs) && !lspResult) {
              const source = readFileSync(abs, "utf8");
              const range = symbolRange(defFile, query) ?? nestedDefinitionRange(source.split("\n"), query);
              if (range) {
                lines.push(`symbol: ${query} [match: symbol]`, `file: ${defFile.path}`, `lines: [${range.start}, ${range.end}]`);
                const sig = source.split("\n")[range.start - 1]?.trim() ?? "";
                if (sig) lines.push(`signature: "${sig.slice(0, 200)}"`);
                if (detail !== "outline") {
                  const raw = source.split("\n").slice(range.start - 1, range.end);
                  const numbered = raw.map((line, i) => `${range.start + i}: ${line}`).join("\n");
                  body = numbered;
                }
              }
            } else if (defFile) {
              lines.push(`definition: ${defFile.path} [match: symbol]`);
            }
            const callers = map.files.filter((entry) => entry.path !== defFile.path && (entry.imports ?? []).includes(defFile.path)).slice(0, 100);
            if (callers.length > 0) {
              lines.push("callers:");
              for (const caller of callers) lines.push(`  ${caller.path}`);
            }
          }
          const envelope = `<inspect query="${query}" mode="symbol" match="symbol">\n${lines.join("\n")}${body ? `\n${body}` : ""}\n</inspect>`;
          return ok(envelope);
        }

        // Mode 5 — ranked keyword find with dense per-file evidence.
        const files = fuzzyFiles(map, query, scope);
        if (files.length === 0) {
          // Symbol, path, and ranker all missed — often a local nested
          // inside a function body, which the map never indexes. Fall back
          // to literal content search (scoped when the caller gave a path)
          // before reporting no matches, so one call finds it. Multi-word
          // queries match files containing ANY term: models describe what
          // they want ("timeout stream abort") rather than single identifiers.
          try {
            const { runProc } = await import("../proc.js");
            const { excludeGlobs } = await import("./safety.js");
            const terms = [...new Set(query.split(/\s+/).filter((t) => t.length >= 3))];
            const patterns = terms.length > 0 ? terms : [query];
            const args = ["--line-number", "--with-filename", "--no-heading", "--color", "never",
              "--max-count", "40", "--context", "2", "-F", ...excludeGlobs()];
            for (const term of patterns) args.push("--regexp", term);
            args.push("--", scope ?? ".");
            const result = await runProc("rg", args, { cwd: ctx.root, timeoutMs: 30_000 });
            const text = (result.stdout ?? "").trimEnd();
            if (result.outcome === "exit" && text) {
              const envelope = `<inspect query="${query}" mode="find" match="content">\n${capText(text, 12 * 1024).text}\n</inspect>`;
              return ok(envelope);
            }
          } catch {
            // content search unavailable — fall through to no-matches
          }
          return ok(
            `<inspect query="${query}" mode="find" match="none">\nno matches for "${query}" in symbols, paths, or contents. Read the file directly if you know it.\n</inspect>`,
          );
        }
        const blocks: string[] = [`<inspect query="${query}" mode="find">`];
        let used = 0;
        for (const entry of files) {
          const file = byPath.get(entry.path);
          const kind = entry.score >= 1_000_000 || entry.reason.endsWith("symbol") ? "symbol"
            : /path match/i.test(entry.reason) ? "path" : "keyword";
          const header = `## ${entry.path} — ${entry.reason} [match: ${kind}]`;
          const evidence: string[] = [];
          for (const symbol of file?.symbols.slice(0, 24) ?? []) {
            // `constructor`/`toString` resolve to inherited functions on a
            // plain object; only a real token array is evidence.
            const raw = entry.symbolVia[symbol.name];
            const via = Array.isArray(raw) ? raw : [];
            if (via.length > 0) evidence.push(`"${via.join('", "')}" → ${symbol.kind} ${symbol.name} (${symbol.line}-${symbol.end})`);
          }
          const parts: string[] = [header];
          if (evidence.length > 0 && detail !== "outline") parts.push(`  ${evidence.slice(0, 12).join("; ")}`);
          if (detail !== "outline" && file) {
            try {
              const source = readFileSync(join(ctx.root, entry.path), "utf8");
              const srcLines = source.split("\n");
              // Locate windows: ±30 lines around each matched line, merged
              // when overlapping, each labeled with its enclosing symbol.
              // Anchors are literal query words plus the definition lines
              // of the matched symbols (ranker matches are fuzzy; the
              // definition line is always real). Keyword search answers
              // "where", not "what" — bodies come from a symbol or file
              // read next.
              const words = query
                .toLowerCase()
                .split(/[^a-z0-9]+/)
                .filter((w) => w.length >= 3);
              const needles = words.length > 0 ? words : [query.toLowerCase()];
              const hitLines = new Set<number>();
              for (let i = 0; i < srcLines.length; i++) {
                const line = srcLines[i]!.toLowerCase();
                if (needles.some((t) => line.includes(t))) hitLines.add(i + 1);
              }
              for (const name of Object.keys(entry.symbolVia).slice(0, 8)) {
                const range = symbolRange(file, name) ?? nestedDefinitionRange(srcLines, name);
                if (range) hitLines.add(range.start);
              }
              const windows: Array<{ start: number; end: number }> = [];
              for (const hit of [...hitLines].sort((a, b) => a - b)) {
                const start = Math.max(1, hit - 30);
                const end = Math.min(srcLines.length, hit + 30);
                const last = windows[windows.length - 1];
                if (last && start <= last.end + 1) last.end = Math.max(last.end, end);
                else windows.push({ start, end });
              }
              for (const window of windows) {
                const center = Math.floor((window.start + window.end) / 2);
                const enclosing = rangeAround(file, center);
                const text = srcLines
                  .slice(window.start - 1, window.end)
                  .map((line, i) => `${window.start + i}: ${line}`)
                  .join("\n");
                const cost = Buffer.byteLength(text, "utf8");
                if (used + cost > FIND_BYTES_CAP) break;
                used += cost;
                parts.push(`### ${entry.path}: ${window.start}-${window.end} of ${srcLines.length} lines (in ${enclosing ? enclosing.name : "top level"})`);
                parts.push(text);
              }
              if (windows.length === 0 && detail === "summary" && srcLines.length <= 200) {
                // Small file: the whole body is the answer.
                const text = srcLines.map((line, i) => `${i + 1}: ${line}`).join("\n");
                const cost = Buffer.byteLength(text, "utf8");
                if (used + cost <= FIND_BYTES_CAP) {
                  used += cost;
                  parts.push(text);
                }
              }
            } catch {
              // unreadable — header still stands
            }
          }
          if (file && (file.imports?.length || map.files.some((f) => (f.imports ?? []).includes(entry.path)))) {
            const importers = map.files.filter((f) => (f.imports ?? []).includes(entry.path)).map((f) => f.path);
            const second = map.files.filter((f) => (f.imports ?? []).some((imported) => importers.includes(imported))).length;
            const relations = [
              ...(file.imports?.length
                ? [`imports ${file.imports.length}: ${file.imports.slice(0, 12).join(", ")}${file.imports.length > 12 ? ", …" : ""}`]
                : []),
              ...(importers.length
                ? [`used by ${importers.length}${second > 0 ? ` (+${second} transitive)` : ""}: ${importers.slice(0, 12).join(", ")}${importers.length > 12 ? ", …" : ""}`]
                : []),
            ].join(" · ");
            if (relations) parts.push(`  ${relations}`);
          }
          const rest = (file?.symbols ?? []).filter((s) => !(s.name in entry.symbolVia)).slice(0, 24);
          if (rest.length > 0 && detail === "full") parts.push(`  also: ${rest.map((s) => `${s.kind} ${s.name} (${s.line}-${s.end})`).join(", ")}`);
          parts.push("");
          const block = parts.join("\n");
          if (used + block.length > FIND_BYTES_CAP + 32 * 1024) break;
          used += block.length;
          blocks.push(block);
        }
        blocks.push("</inspect>");
        const envelope = blocks.join("\n");
        return ok(envelope);
      } catch (error) {
        return fail(`inspect failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    },
  };
}
