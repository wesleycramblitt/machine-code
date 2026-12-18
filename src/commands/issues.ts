/**
 * machine_code — issue commands: list, show, create, update, delete.
 *
 * Agents create, change, and delete issues only through issue:create,
 * issue:update, and issue:delete. The handlers reuse the plan layer
 * (writeIssue, updateIssueContents, updateIssueMeta, moveIssue, rmIssue)
 * and accept only legal directories computed by issueDir. Raw write/edit
 * tools must not target .machine_code/issues/ paths directly. Issues are
 * local-only and never committed.
 *
 * Roles: architect may call issue:create, issue:update, and issue:delete.
 * Engineer and reference must not call issue:create, issue:update, or
 * issue:delete.
 *
 * Remote authoring: passing `mount` targets a mounted repo (a `mounts.toml`
 * entry that is a git repo with a `.machine_code/` tree). issue:list
 * and issue:show read that mount's issues tree; issue:create and issue:update
 * write a NEW issue under `.<mount>/.machine_code/issues/` — the single
 * allowed write under a readonly mount. A remote write is NOT a local
 * curation change: it never calls recordChangedIssue, so it can never trip
 * this repo's issue-curation:verify gate. Writing a remote issue is
 * architect-only and only permitted for git-repo-with-.machine_code mounts.
 */
import { existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join, relative, sep } from "node:path";
import { layout } from "../paths.js";
import { getExternalMounts } from "../external/env.js";
import {
  findIssue,
  issueDir,
  ISSUE_KINDS,
  legalStatus,
  listIssues,
  listIssuesUnder,
  findIssueUnder,
  moveIssue,
  moveRemoteIssue,
  allowScriptErrors,
  postScriptErrors,
  parseKind,
  safeIssuePath,
  statusesForKind,
  updateIssueContents,
  updateIssueMeta,
  updateRemoteIssueContents,
  updateRemoteIssueMeta,
  writeIssue,
  writeRemoteIssue,
  type IssueKind,
  type IssueStatus,
} from "../plan/issues.js";
import { slugify } from "../plan/slug.js";
import { scheduleCommit } from "../meta-repo.js";
import type { CommandSpec } from "./registry.js";

const ISSUE_DIRS = [
  ".machine_code/issues/ideas",
  ".machine_code/issues/ideas/.researched",
  ".machine_code/issues/features/todo",
  ".machine_code/issues/features/needs-human-review",
  ".machine_code/issues/features/failed-gates",
  ".machine_code/issues/features/failed-human-review",
  ".machine_code/issues/features/blocked",
  ".machine_code/issues/features/done",
  ".machine_code/issues/bugs/todo",
  ".machine_code/issues/bugs/needs-human-review",
  ".machine_code/issues/bugs/failed-gates",
  ".machine_code/issues/bugs/failed-human-review",
  ".machine_code/issues/bugs/blocked",
  ".machine_code/issues/bugs/done",
];

/** Extract header fields from an issue file (plain `key: value` lines at the top). */
function frontMatter(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  const lines = text.split("\n");
  for (const line of lines) {
    if (line.trim() === "") break; // blank line separates headers from body
    const colon = line.indexOf(":");
    if (colon > 0) {
      const key = line.slice(0, colon).trim();
      const value = line.slice(colon + 1).trim();
      if (key && value && !key.startsWith("#")) out[key] = value;
    }
  }
  return out;
}

/** Find an issue file by slug across all possible paths. */
function findIssueFile(root: string, slug: string): { path: string; text: string } | null {
  // Try direct path first
  for (const dir of ISSUE_DIRS) {
    const full = join(root, dir, `${slug}.md`);
    if (existsSync(full)) return { path: join(dir, `${slug}.md`), text: readFileSync(full, "utf8") };
  }
  return null;
}

function asString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
}

function asList(value: unknown): string[] | undefined {
  if (value === undefined) return undefined;
  if (Array.isArray(value)) {
    const out = value.filter((entry): entry is string => typeof entry === "string").map((entry) => entry.trim()).filter(Boolean);
    return out;
  }
  if (typeof value === "string") {
    const out = value.split(",").map((entry) => entry.trim()).filter(Boolean);
    return out;
  }
  return undefined;
}

function normalizeRel(raw: string): string {
  return raw.replace(/\\/g, "/").replace(/^\.\//, "").trim();
}

function expectedRelFor(repoRoot: string, kind: IssueKind, status: IssueStatus, slug: string): string {
  const abs = join(issueDir(layout(repoRoot), kind, status), `${slug}.md`);
  return relative(repoRoot, abs).split(sep).join("/");
}

function legalIssueDirs(repoRoot: string): Set<string> {
  const out = new Set<string>();
  for (const kind of ISSUE_KINDS) {
    for (const status of statusesForKind(kind)) {
      const abs = issueDir(layout(repoRoot), kind, status);
      out.add(relative(repoRoot, abs).split(sep).join("/"));
    }
  }
  return out;
}

/**
 * Resolve a `mount:` target against the repo's `mounts.toml`.
 * Returns "local" when no mount was requested (the default). A requested
 * mount must be a git repo with a `.machine_code/` tree (`gitRoot` and
 * `machineCodePresent`): that is the only mount an architect may write remote
 * issues into. Anything else is refused before any plan-layer call.
 */
function remoteMountRoot(
  ctx: { repoRoot?: string; root: string },
  mount: unknown,
): { kind: "local" } | { kind: "remote"; root: string; name: string } | { kind: "invalid"; reason: string } {
  const name = asString(mount);
  if (!name) return { kind: "local" };
  const { mounts } = getExternalMounts(ctx.repoRoot ?? ctx.root);
  const hit = mounts.find((m) => m.name === name);
  if (!hit) {
    return { kind: "invalid", reason: `mount ${JSON.stringify(name)} is not a mounted folder; see the repo's mounts.toml` };
  }
  if (!hit.gitRoot) {
    return { kind: "invalid", reason: `mount ${JSON.stringify(name)} is not a git repository; remote issue authoring needs a repo mount` };
  }
  if (!hit.machineCodePresent) {
    return { kind: "invalid", reason: `mount ${JSON.stringify(name)} has no .machine_code tree; a repo mount must carry .machine_code/` };
  }
  return { kind: "remote", root: hit.gitRoot, name };
}

/** Append an issue rel to the run's changed-issue log for issue-curation:verify. */
function recordChangedIssue(ctx: { runDir?: string }, rel: string): void {
  if (!ctx.runDir || !rel) return;
  const file = join(ctx.runDir, "issues-changed.json");
  let list: string[] = [];
  try {
    const raw = readFileSync(file, "utf8");
    const parsed: unknown = JSON.parse(raw);
    if (Array.isArray(parsed)) list = parsed.filter((e): e is string => typeof e === "string");
  } catch {
    list = [];
  }
  if (!list.includes(rel)) list.push(rel);
  try {
    writeFileSync(file, JSON.stringify(list), "utf8");
  } catch {
    // Tracking is best-effort; the gate reports an empty change set clearly.
  }
}

export function issueCommands(root: string): CommandSpec[] {
  return [
    {
      name: "issue:list",
      description:
        "List all issues grouped by kind and status. Shows slug, title, priority, acceptance, and tags for each.",
      binary: "fs",
      args: () => [],
      schema: {
        kind: { type: "string", description: "Filter: ideas | features | bugs | references." },
        status: { type: "string", description: "Filter: a legal status dir (todo | needs-human-review | failed-gates | failed-human-review | blocked | done; ideas also needs-research | researched)." },
        mount: { type: "string", description: "Scope to a mounted repo's issue tree instead of this repo: a mount name from the repo's mounts.toml. The mount must be a git repo with a .machine_code tree." },
      },
      readonly: true,
      timeoutMs: 10_000,
      handler: async (args, ctx) => {
        const kindFilter = (args.kind as string | undefined)?.trim();
        const statusFilter = (args.status as string | undefined)?.trim();
        const remote = remoteMountRoot(ctx, args.mount);
        if (remote.kind === "invalid") return { text: remote.reason, isError: true };
        const listRoot = remote.kind === "remote" ? remote.root : (ctx.repoRoot ?? ctx.root);
        // Fail fast on bad filters: an unknown kind/status silently matches
        // nothing, and the model reads "no issues found" as "no issues exist"
        // (observed: 65-turn list/show loop over kind:"todo"). Same
        // vocabulary as issue:create.
        const kindParsed = kindFilter ? parseKind(kindFilter) : undefined;
        if (kindFilter && !kindParsed) {
          return { text: `bad kind ${JSON.stringify(kindFilter)}; use ideas | features | bugs | references`, isError: true };
        }
        if (
          statusFilter &&
          !(kindParsed ? legalStatus(kindParsed, statusFilter) : legalStatus("ideas", statusFilter) || legalStatus("features", statusFilter))
        ) {
          return {
            text: `bad status ${JSON.stringify(statusFilter)}; use ${[...new Set([...statusesForKind("ideas"), ...statusesForKind("features")])].join(" | ")}`,
            isError: true,
          };
        }
        const lines: string[] = [];

        for (const dir of ISSUE_DIRS) {
          // Derive kind/status from directory path
          const parts = dir.replace(".machine_code/issues/", "").split("/");
          const kind = parts[0]!;
          const rawStatus = parts.length > 1 ? parts[1]! : kind === "ideas" ? "needs-research" : "todo";
          const status = rawStatus === ".researched" ? "researched" : rawStatus;

          if (kindParsed && kind !== kindParsed) continue;
          if (statusFilter && status !== statusFilter) continue;

          const fullDir = join(listRoot, dir);
          if (!existsSync(fullDir)) continue;

          let names: string[] = [];
          try {
            names = readdirSync(fullDir)
              .filter((f) => f.endsWith(".md") && f !== "_template.md")
              .map((f) => f.replace(/\.md$/, ""))
              .sort();
          } catch { names = []; }

          if (names.length === 0) continue;

          for (const slug of names) {
            const issuePath = join(listRoot, dir, `${slug}.md`);
            const text = existsSync(issuePath) ? readFileSync(issuePath, "utf8") : "";
            const meta = frontMatter(text);
            const firstLine = text.split("\n").find((l) => l.startsWith("# "));
            const title = firstLine?.replace(/^#\s*/, "").trim() ?? slug;
            const tags = [meta.priority, meta.acceptance, meta.tags].filter(Boolean).join(" · ");
            lines.push(`${status}:${slug} — ${title}${tags ? ` (${tags})` : ""}`);
          }
        }

        if (lines.length === 0) {
          const scope = [kindFilter && `kind: ${kindFilter}`, statusFilter && `status: ${statusFilter}`]
            .filter(Boolean)
            .join(", ");
          return { text: scope ? `no issues found (${scope})` : "no issues found", isError: false };
        }
        return { text: lines.join("\n"), isError: false };
      },
    },
    {
      name: "issue:show",
      description:
        "Read the full body of one issue by slug or path. Use issue:list to find slugs.",
      binary: "fs",
      args: () => [],
      schema: {
        slug: { type: "string", description: "Issue slug (the filename without .md). Use issue:list to discover slugs." },
        path: { type: "string", description: "Explicit repo-relative path (.machine_code/issues/.../slug.md). Overrides slug." },
        mount: { type: "string", description: "Read from a mounted repo's issue tree instead of this repo: a mount name from the repo's mounts.toml that is a git repo with a .machine_code tree." },
      },
      readonly: true,
      timeoutMs: 10_000,
      handler: async (args, ctx) => {
        const slug = (args.slug as string | undefined)?.trim();
        const path = (args.path as string | undefined)?.trim();
        const remote = remoteMountRoot(ctx, args.mount);
        if (remote.kind === "invalid") return { text: remote.reason, isError: true };
        const showRoot = remote.kind === "remote" ? remote.root : (ctx.repoRoot ?? ctx.root);

        let issuePath: string | null = null;
        let issueText: string | null = null;

        if (path) {
          const full = join(showRoot, path);
          if (!existsSync(full)) return { text: `file not found: ${path}`, isError: true };
          issuePath = path;
          issueText = readFileSync(full, "utf8");
        } else if (slug) {
          const found = findIssueFile(showRoot, slug);
          if (!found) return { text: `issue not found: ${slug}. Use issue:list to find slugs.`, isError: true };
          issuePath = found.path;
          issueText = found.text;
        } else {
          return { text: "issue:show requires slug or path", isError: true };
        }

        const meta = frontMatter(issueText!);
        const header = [`path: ${issuePath}`];
        for (const [k, v] of Object.entries(meta)) header.push(`${k}: ${v}`);
        return { text: `${header.join("\n")}\n\n${issueText!}`, isError: false };
      },
    },
    {
      name: "issue:create",
      description:
        "Create one issue via the plan layer. Architect role may call this; engineer and reference roles must not. Rejects bad kinds, bad statuses, and bad paths. Only legal dirs from issueDir are accepted.",
      binary: "fs",
      args: () => [],
      schema: {
        kind: { type: "string", required: true, description: "ideas | features | bugs | references." },
        slug: { type: "string", required: true, description: "Issue slug from the behavior change (e.g. cart-tax-display). Never untitled." },
        prompt: { type: "string", required: true, description: "Issue body (min 200 chars for features/bugs, 20 for ideas): observable change, current state with file:line anchors, verification. Never the slug." },
        status: { type: "string", description: "Status dir (default needs-research for ideas, todo otherwise)." },
        title: { type: "string", description: "Optional heading above the prompt." },
        priority: { type: "string", description: "low | medium | high." },
        depends: { type: "string", description: "Comma-separated dependency slugs." },
        files: { type: "string", required: true, description: "REQUIRED for features/bugs: comma-separated repo paths or globs the issue touches." },
        tags: { type: "string", description: "Comma-separated tags." },
        acceptance: { type: "string", required: true, description: "REQUIRED for features/bugs: comma-separated gate names from .machine_code/gates.toml (e.g. build, test)." },
        allow: { type: "string", description: "Optional comma-separated script names allowed for this issue's runs only (allow once, not Trust). Use only when the work needs a reusable command that is missing from allowed_scripts.toml. Features/bugs only." },
        post: { type: "string", description: "Optional comma-separated post-merge scripts: work that must always run after this issue merges (e.g. \"sync, release\"). Each entry: a script name from allowed_scripts.toml followed by argv tokens (no commas/quoting inside an entry). Features/bugs only." },
        verification: { type: "string", description: "direct | verified." },
        review: { type: "string", description: "none | human." },
        keywords: { type: "string", description: "Comma-separated search phrases." },
        references: { type: "string", description: "Comma-separated exact store citations." },
        path: { type: "string", description: "Optional explicit repo-relative path. Must equal the legal issueDir path." },
        mount: { type: "string", description: "Write a NEW issue into a mounted repo's .machine_code/issues tree instead of this repo: a mount name from the repo's mounts.toml that is a git repo with a .machine_code tree. A remote write is not a local curation change and is never recorded for issue-curation:verify." },
      },
      readonly: false,
      timeoutMs: 10_000,
      handler: async (args, ctx) => {
        const remote = remoteMountRoot(ctx, args.mount);
        if (remote.kind === "invalid") return { text: remote.reason, isError: true };
        const isRemote = remote.kind === "remote";
        const repoRoot = isRemote ? remote.root : (ctx.repoRoot ?? ctx.root);
        const kindRaw = asString(args.kind);
        if (!kindRaw) return { text: "issue:create requires kind (ideas | features | bugs | references)", isError: true };
        const kind = parseKind(kindRaw);
        if (!kind) return { text: `bad kind ${JSON.stringify(kindRaw)}; use ideas | features | bugs`, isError: true };
        const statusRaw = asString(args.status) ?? (kind === "ideas" ? "needs-research" : "todo");
        if (!legalStatus(kind, statusRaw)) {
          return { text: `bad status ${JSON.stringify(statusRaw)} for ${kind}`, isError: true };
        }
        const status = statusRaw as IssueStatus;
        const pathRaw = asString(args.path);
        const slugRaw = asString(args.slug) ?? (pathRaw ? basename(normalizeRel(pathRaw), ".md") : undefined);
        if (!slugRaw) {
          return { text: "issue:create requires slug (e.g. slug: \"cart-tax-display\"); refusing to create untitled", isError: true };
        }
        const slug = slugify(slugRaw);
        if (!slug) return { text: "bad slug: slug becomes empty", isError: true };
        if (slug === "untitled") {
          return { text: "bad slug \"untitled\": derive the slug from the behavior change (e.g. slug: \"cart-tax-display\")", isError: true };
        }
        const l = layout((ctx.repoRoot ?? ctx.root));
        if (isRemote) {
          // Remote authoring: refuse to shadow an issue that already exists in
          // the mounted repo's own issues tree (listIssuesUnder).
          if (findIssueUnder(repoRoot, slug)) return { text: `issue ${slug} already exists in mount`, isError: true };
        } else {
          if (findIssue(l, slug)) return { text: `issue ${slug} already exists`, isError: true };
        }
        if (pathRaw) {
          const norm = normalizeRel(pathRaw);
          if (!safeIssuePath(l, norm)) return { text: `bad path ${JSON.stringify(pathRaw)}: escapes the worktree`, isError: true };
          if (!norm.startsWith(".machine_code/issues/") || !norm.endsWith(".md")) {
            return { text: `bad path ${JSON.stringify(pathRaw)}: only legal .machine_code/issues/ dirs from issueDir`, isError: true };
          }
          const expected = expectedRelFor(repoRoot, kind, status, slug);
          if (norm !== expected) {
            return { text: `bad path ${JSON.stringify(pathRaw)}: expected ${expected} (legal dirs come from issueDir)`, isError: true };
          }
        }
        const promptRaw = asString(args.prompt);
        if (!promptRaw) {
          return { text: "issue:create requires prompt (the issue body); refusing to create an empty issue", isError: true };
        }
        if (promptRaw === slug || promptRaw === slugRaw) {
          return { text: "bad prompt: prompt must describe the behavior change, not repeat the slug", isError: true };
        }
        // Placeholders waste engineer turns. Features/bugs need a real body;
        // ideas may stay short but never a word or two.
        const minPrompt = kind === "ideas" ? 20 : 200;
        if (promptRaw.length < minPrompt) {
          return {
            text: `bad prompt: ${kind} prompt is ${promptRaw.length} chars, need at least ${minPrompt}. ` +
              (kind === "ideas"
                ? "State the direction in a sentence or two."
                : "Describe the observable behavior change, current state with file:line anchors, and how to verify it — or keep investigating/ask first."),
            isError: true,
          };
        }
        const prompt = promptRaw;
        const reviewRaw = asString(args.review) ?? "none";
        if (reviewRaw !== "none" && reviewRaw !== "human") return { text: "--review must be none|human", isError: true };
        const verificationRaw = asString(args.verification) ?? "direct";
        if (verificationRaw !== "direct" && verificationRaw !== "verified") {
          return { text: "--verification must be direct|verified", isError: true };
        }
        // Features/bugs must name their footprint and gate explicitly. The
        // plan layer would silently default these (build, no files),
        // which lets placeholders pass issue-curation:verify.
        if (kind !== "ideas") {
          const files = asList(args.files);
          if (!files || files.length === 0) {
            return { text: `issue:create requires files for ${kind} (e.g. files: "src/checkout/cart.ts"); investigate first, never guess`, isError: true };
          }
          const acceptance = asList(args.acceptance);
          if (!acceptance || acceptance.length === 0) {
            return { text: `issue:create requires acceptance for ${kind} (e.g. acceptance: "build"); name the gate that proves it`, isError: true };
          }
          const postEntries = asList(args.post) ?? [];
          const badPost = postScriptErrors(kind, postEntries);
          if (badPost.length > 0) return { text: badPost[0]!, isError: true };
          const allowEntries = asList(args.allow) ?? [];
          const badAllow = allowScriptErrors(kind, allowEntries);
          if (badAllow.length > 0) return { text: badAllow[0]!, isError: true };
          const keywords = asList(args.keywords);
          if (!keywords || keywords.length === 0) {
            return {
              text:
                `issue:create requires keywords for ${kind} — exact symbols, UI strings, or commands the engineer should search for ` +
                `(e.g. keywords: "resolveExternalRead, allowlistUnderMount, getExternalMounts")`,
              isError: true,
            };
          }
        }
        try {
          const payload = {
            kind,
            status,
            slug,
            prompt,
            ...(asString(args.title) ? { title: asString(args.title)! } : {}),
            ...(asString(args.priority) ? { priority: asString(args.priority)! } : {}),
            ...(asList(args.depends) ? { depends: asList(args.depends)! } : {}),
            ...(asList(args.files) ? { files: asList(args.files)! } : {}),
            ...(asList(args.tags) ? { tags: asList(args.tags)! } : {}),
            ...(asList(args.acceptance) ? { acceptance: asList(args.acceptance)! } : {}),
            ...(asList(args.allow) ? { allow: asList(args.allow)! } : {}),
            ...(asList(args.post) ? { post: asList(args.post)! } : {}),
            ...(asList(args.keywords) ? { keywords: asList(args.keywords)! } : {}),
            ...(asList(args.references) ? { references: asList(args.references)! } : {}),
            verification: verificationRaw as "direct" | "verified",
            review: reviewRaw as "none" | "human",
          };
          if (isRemote) {
            // Remote write: NOT a local curation change. It must never call
            // recordChangedIssue, so a remote issue write can never trip this
            // repo's issue-curation:verify gate. It writes under the mount's
            // `.machine_code/issues/` tree and never touches this repo's
            // .gitignore or script gates (the caller supplies acceptance).
            const created = writeRemoteIssue(repoRoot, payload);
            return { text: `created ${created.rel} on mount ${remote.name}`, isError: false };
          }
          const created = writeIssue(l, payload);
          recordChangedIssue(ctx, created.rel);
          return { text: `created ${created.rel}`, isError: false };
        } catch (error) {
          return { text: (error as Error).message, isError: true };
        }
      },
    },
    {
      name: "issue:update",
      description:
        "Update one issue via the plan layer. Architect role may call this; engineer and reference roles must not. Rejects bad statuses and bad paths.",
      binary: "fs",
      args: () => [],
      schema: {
        slug: { type: "string", description: "Issue slug." },
        path: { type: "string", description: "Explicit repo-relative issue path. Must be a legal issueDir path." },
        prompt: { type: "string", description: "New prompt body." },
        status: { type: "string", description: "Move the issue to this status." },
        priority: { type: "string", description: "low | medium | high." },
        depends: { type: "string", description: "Comma-separated dependency slugs." },
        files: { type: "string", description: "Comma-separated repo paths or globs." },
        tags: { type: "string", description: "Comma-separated tags." },
        acceptance: { type: "string", description: "Comma-separated gate commands." },
        allow: { type: "string", description: "Comma-separated script names allowed for this issue's runs only (allow once, not Trust). Empty clears." },
        post: { type: "string", description: "Comma-separated post-merge scripts (<name> [argv…] entries) the runner executes on main after merge. Empty clears." },
        verification: { type: "string", description: "direct | verified." },
        review: { type: "string", description: "none | human." },
        keywords: { type: "string", description: "Comma-separated search phrases." },
        commit: { type: "string", description: "Landing commit reference." },
        branch: { type: "string", description: "Feature branch name." },
        mount: { type: "string", description: "Update an issue in a mounted repo's .machine_code/issues tree instead of this repo: a mount name from the repo's mounts.toml that is a git repo with a .machine_code tree. A remote update is not a local curation change and is never recorded for issue-curation:verify." },
      },
      readonly: false,
      timeoutMs: 10_000,
      handler: async (args, ctx) => {
        const l = layout((ctx.repoRoot ?? ctx.root));
        const remote = remoteMountRoot(ctx, args.mount);
        if (remote.kind === "invalid") return { text: remote.reason, isError: true };
        const isRemote = remote.kind === "remote";
        const repoRoot = isRemote ? remote.root : (ctx.repoRoot ?? ctx.root);
        const slugRaw = asString(args.slug);
        const pathRaw = asString(args.path);
        if (!slugRaw && !pathRaw) return { text: "issue:update requires slug or path", isError: true };
        let slug = slugRaw ? slugify(slugRaw) : "";
        if (pathRaw) {
          const norm = normalizeRel(pathRaw);
          if (!safeIssuePath(l, norm)) return { text: `bad path ${JSON.stringify(pathRaw)}: escapes the worktree`, isError: true };
          if (!norm.startsWith(".machine_code/issues/") || !norm.endsWith(".md")) {
            return { text: `bad path ${JSON.stringify(pathRaw)}: only legal .machine_code/issues/ dirs from issueDir`, isError: true };
          }
          const dir = dirname(norm);
          if (!legalIssueDirs(repoRoot).has(dir)) {
            return { text: `bad path ${JSON.stringify(pathRaw)}: ${dir} is not a legal issueDir`, isError: true };
          }
          const byPath = listIssuesUnder(repoRoot).find((entry) => entry.rel === norm);
          if (!byPath) return { text: `issue not found: ${pathRaw}`, isError: true };
          if (slug && byPath.slug !== slug) {
            return { text: `bad path ${JSON.stringify(pathRaw)}: does not match slug ${slug}`, isError: true };
          }
          slug = byPath.slug;
        }
        const issue = findIssueUnder(repoRoot, slug);
        if (!issue) return { text: `issue not found: ${slug}`, isError: true };
        // The run's own issue is always a local repo issue; a remote target can
        // never be the run's own issue, so only guard the local path.
        if (!isRemote && ctx.issuePath && issue.rel === ctx.issuePath) {
          return { text: `refusing to update the run's own issue (${issue.rel}); the harness owns its status`, isError: true };
        }
        const statusRaw = asString(args.status);
        if (statusRaw && !legalStatus(issue.kind, statusRaw)) {
          return { text: `bad status ${JSON.stringify(statusRaw)} for ${issue.kind}`, isError: true };
        }
        const verificationRaw = asString(args.verification);
        if (verificationRaw && verificationRaw !== "direct" && verificationRaw !== "verified") {
          return { text: "--verification must be direct|verified", isError: true };
        }
        const reviewRaw = asString(args.review);
        if (reviewRaw && reviewRaw !== "none" && reviewRaw !== "human") {
          return { text: "--review must be none|human", isError: true };
        }
        try {
          let current = issue.slug;
          const promptUpdate = asString(args.prompt);
          if (promptUpdate !== undefined) {
            const minPrompt = issue.kind === "ideas" ? 20 : 200;
            if (promptUpdate.length < minPrompt) {
              return { text: `bad prompt: ${issue.kind} prompt is ${promptUpdate.length} chars, need at least ${minPrompt}`, isError: true };
            }
          }
          const hasContents =
            args.prompt !== undefined ||
            args.priority !== undefined ||
            args.tags !== undefined ||
            args.depends !== undefined ||
            args.files !== undefined ||
            args.acceptance !== undefined ||
            args.allow !== undefined ||
            args.post !== undefined ||
            args.keywords !== undefined ||
            verificationRaw !== undefined ||
            reviewRaw !== undefined;
          if (hasContents) {
            const patch = {
              prompt: asString(args.prompt) ?? issue.body,
              ...(args.priority !== undefined ? { priority: asString(args.priority) ?? "" } : {}),
              ...(args.tags !== undefined ? { tags: asList(args.tags) ?? [] } : {}),
              ...(args.depends !== undefined ? { depends: asList(args.depends) ?? [] } : {}),
              ...(args.files !== undefined ? { files: asList(args.files) ?? [] } : {}),
              ...(args.acceptance !== undefined ? { acceptance: asList(args.acceptance) ?? [] } : {}),
              ...(args.allow !== undefined ? { allow: asList(args.allow) ?? [] } : {}),
              ...(args.post !== undefined ? { post: asList(args.post) ?? [] } : {}),
              ...(args.keywords !== undefined ? { keywords: asList(args.keywords) ?? [] } : {}),
              ...(verificationRaw ? { verification: verificationRaw as "direct" | "verified" } : {}),
              ...(reviewRaw ? { review: reviewRaw as "none" | "human" } : {}),
            };
            const updated = isRemote
              ? updateRemoteIssueContents(repoRoot, current, patch)
              : updateIssueContents(l, current, patch);
            if (!updated) return { text: `issue not found: ${slug}`, isError: true };
          }
          const commitRaw = asString(args.commit);
          const branchRaw = asString(args.branch);
          if (commitRaw !== undefined || branchRaw !== undefined) {
            const metaPatch = {
              ...(commitRaw !== undefined ? { commit: commitRaw } : {}),
              ...(branchRaw !== undefined ? { branch: branchRaw } : {}),
            };
            const updated = isRemote
              ? updateRemoteIssueMeta(repoRoot, current, metaPatch)
              : updateIssueMeta(l, current, metaPatch);
            if (!updated) return { text: `issue not found: ${slug}`, isError: true };
          }
          if (statusRaw && statusRaw !== issue.status) {
            const moved = isRemote
              ? moveRemoteIssue(repoRoot, current, statusRaw as IssueStatus)
              : moveIssue(l, current, statusRaw as IssueStatus);
            if (!moved) return { text: `issue not found: ${slug}`, isError: true };
            // A remote status move is not a local curation change: never
            // record it into this repo's issue-curation:verify log.
            if (!isRemote) recordChangedIssue(ctx, moved.rel);
            return { text: `updated ${moved.rel}${isRemote ? ` on mount ${remote.name}` : ""}`, isError: false };
          }
          const refreshed = isRemote ? findIssueUnder(repoRoot, current) : findIssue(l, current);
          if (refreshed && !isRemote) recordChangedIssue(ctx, refreshed.rel);
          return { text: `updated ${refreshed ? refreshed.rel : current}${isRemote ? ` on mount ${remote.name}` : ""}`, isError: false };
        } catch (error) {
          return { text: (error as Error).message, isError: true };
        }
      },
    },
    {
      name: "issue:delete",
      description:
        "Delete one issue file. Architect role may call this; issue curation is not worktree mutation. Rejects bad paths.",
      binary: "fs",
      args: () => [],
      schema: {
        slug: { type: "string", description: "Issue slug." },
        path: { type: "string", description: "Explicit repo-relative issue path. Must be a legal issueDir path." },
      },
      readonly: false,
      timeoutMs: 10_000,
      handler: async (args, ctx) => {
        const l = layout((ctx.repoRoot ?? ctx.root));
        const slugRaw = asString(args.slug);
        const pathRaw = asString(args.path);
        if (!slugRaw && !pathRaw) return { text: "issue:delete requires slug or path", isError: true };
        let slug = slugRaw ? slugify(slugRaw) : "";
        if (pathRaw) {
          const norm = normalizeRel(pathRaw);
          if (!safeIssuePath(l, norm)) return { text: `bad path ${JSON.stringify(pathRaw)}: escapes the worktree`, isError: true };
          if (!norm.startsWith(".machine_code/issues/") || !norm.endsWith(".md")) {
            return { text: `bad path ${JSON.stringify(pathRaw)}: only legal .machine_code/issues/ dirs from issueDir`, isError: true };
          }
          const dir = dirname(norm);
          if (!legalIssueDirs((ctx.repoRoot ?? ctx.root)).has(dir)) {
            return { text: `bad path ${JSON.stringify(pathRaw)}: ${dir} is not a legal issueDir`, isError: true };
          }
          const byPath = listIssues(l).find((entry) => entry.rel === norm);
          if (!byPath) return { text: `issue not found: ${pathRaw}`, isError: true };
          if (slug && byPath.slug !== slug) {
            return { text: `bad path ${JSON.stringify(pathRaw)}: does not match slug ${slug}`, isError: true };
          }
          slug = byPath.slug;
        }
        const issue = findIssue(l, slug);
        if (!issue) return { text: `issue not found: ${slug}`, isError: true };
        if (ctx.issuePath && issue.rel === ctx.issuePath) {
          return { text: `refusing to delete the run's own issue (${issue.rel})`, isError: true };
        }
        rmSync(issue.path, { force: true });
        // Deleting is an issue change like any other: stage only this path.
        scheduleCommit(l.repoRoot, [issue.rel.replace(/^\.machine_code\//, "")], `Delete ${issue.slug}`);
        recordChangedIssue(ctx, issue.rel);
        return { text: `deleted ${issue.rel}`, isError: false };
      },
    },
  ];
}
