/**
 * machine_code — issues: the single work tree (local-only, never committed).
 *
 * Status is the directory:
 *
 *   .machine_code/issues/
 *     ideas/
 *       <slug>.md              needs research
 *       .researched/<slug>.md  researched
 *     features/{todo,needs-human-review,failed-gates,failed-human-review,blocked,done}/<slug>.md
 *     bugs/{todo,needs-human-review,failed-gates,failed-human-review,blocked,done}/<slug>.md
 *     references/{todo,done}/<slug>.md
 *
 * An issue file is plain markdown whose text IS the prompt — nothing else is
 * required. Optional `key: value` header lines at the very top set metadata
 * (`priority`, `review`, `tags`, `depends`, `acceptance`, `verify`,
 * `verification`), followed by a blank line:
 *
 *   priority: high
 *   tags: tui, perf
 *   acceptance: gate:build
 *
 *   # Make lookups fast
 *
 *   Swap the linear scan for an index.
 *
 * Legacy `---` TOML front-matter files still read; they are rewritten in the
 * new form on the next touch. There is no "archived": a human deletes an issue
 * with issue:delete when it is no longer wanted.
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync, rmSync } from "node:fs";
import { randomBytes, createHash } from "node:crypto";
import { join, relative, resolve, sep } from "node:path";
import { parse } from "smol-toml";
import { hasGate } from "../gates-config.js";
import { scheduleCommit } from "../meta-repo.js";
import type { Layout } from "../paths.js";
import { slugify } from "./slug.js";

export const ISSUES_DIR = ".machine_code/issues";
export const ISSUE_KINDS = ["ideas", "features", "bugs", "references"] as const;
export type IssueKind = (typeof ISSUE_KINDS)[number];

/** Ideas live at the root (needs research), under `.researched/`, or in
 * `blocked/` after an architect run fails. A human moves a blocked idea back
 * to needs-research to retry it; the orchestrator never re-dispatches a
 * blocked idea on its own. */
export const IDEA_STATUSES = ["needs-research", "researched", "blocked"] as const;
/** Reference bundles are either queued or built — no review/failure dirs. */
export const REFERENCE_STATUSES = ["todo", "done"] as const;
/** Features and bugs use explicit work and failure directories. */
export const ENGINEER_STATUSES = [
  "todo",
  "needs-human-review",
  "failed-gates",
  "failed-human-review",
  "blocked",
  "done",
] as const;
export type IdeaStatus = (typeof IDEA_STATUSES)[number];
export type ReferenceStatus = (typeof REFERENCE_STATUSES)[number];
export type EngineerStatus = (typeof ENGINEER_STATUSES)[number];
export type IssueStatus = IdeaStatus | ReferenceStatus | EngineerStatus;
/** Statuses a new engineer attempt may start from. */
export const ENGINEER_WORK_STATUSES: readonly EngineerStatus[] = [
  "todo",
  "failed-gates",
  "failed-human-review",
];
/** Display-only status for a todo item with a live run. */
export type DisplayStatus = IssueStatus | "in-progress";

export const ISSUE_KIND_LABELS: Record<IssueKind, string> = {
  ideas: "Ideas",
  features: "Features",
  bugs: "Bugs",
  references: "References",
};

/** Gates that prove a curation or reference run, never a build. A feature or
 * bug carrying one of these would "pass" without the code existing — the
 * architect's own gate, misfiled onto work for the engineer. */
export const CURATION_GATES: readonly string[] = [
  "issue-curation:verify",
  "reference:verify",
];

/** Gates that no longer exist. `research:verify` became `issue-curation:verify`
 * when the role was renamed; stored issues keep working without a migration. */
const LEGACY_GATES: Record<string, string> = {
  "research:verify": "issue-curation:verify",
  // Gates now come from .machine_code/gates.toml. Stored issues still carry
  // the old script:/make: names; normalize them on read.
  "script:build": "gate:build",
  "script:test": "gate:test",
  "make:build": "gate:build",
  "make:test": "gate:test",
};

export function normalizeGate(gate: string): string {
  return LEGACY_GATES[gate] ?? gate;
}

/** Retired names must also be rewritten when gates are read back from an
 * issue file. `research:verify` was retired but old idea files still carry
 * it, so leaving it unnormalized makes those runs block forever on an
 * unknown command. */
export function normalizeAcceptance(gates: readonly string[]): string[] {
  return gates
    .map((gate) => normalizeGate(gate.trim()))
    .filter((gate) => gate.length > 0);
}

/** Acceptance entries that are illegal for a kind. Empty means the list is fine. */
export function gateErrors(kind: IssueKind, acceptance: readonly string[]): string[] {
  if (kind === "ideas") {
    // An idea is research, not implementation. A build/test gate on it makes
    // an architect run try to satisfy the engineer's contract.
    return acceptance
      .filter((gate) => gate !== "issue-curation:verify")
      .map(
        (gate) =>
          `${gate} is not a curation gate; an idea may only run issue-curation:verify — move implementation gates to its features/bugs`,
      );
  }
  if (kind === "references") {
    return acceptance
      .filter((gate) => gate !== "reference:verify")
      .map(
        (gate) =>
          `${gate} is not a reference gate; a reference issue may only run reference:verify`,
      );
  }
  return acceptance
    .filter((gate) => CURATION_GATES.includes(gate))
    .map(
      (gate) =>
        `${gate} proves a curation run, not a build — features/bugs need an acceptance gate that proves the code (e.g. gate:build)`,
    );
}

/** Slugs that sit on a `depends:` cycle. Self-dependencies are ignored
 * (callers already do), and unknown slugs never block, so neither can form
 * a cycle. A cycle is a hard scheduling deadlock: every member waits on
 * another member, so none can ever satisfy `depends`. */
export function cyclicDepends(issues: readonly Pick<Issue, "slug" | "depends">[]): string[] {
  const known = new Set(issues.map((issue) => issue.slug));
  const edges = new Map(
    issues.map((issue) => [
      issue.slug,
      issue.depends.filter((dep) => dep !== issue.slug && known.has(dep)),
    ]),
  );
  const state = new Map<string, number>();
  const stack: string[] = [];
  const cycles = new Set<string>();
  const visit = (slug: string): void => {
    state.set(slug, 1);
    stack.push(slug);
    for (const dep of edges.get(slug) ?? []) {
      const seen = state.get(dep) ?? 0;
      if (seen === 0) visit(dep);
      else if (seen === 1) {
        const at = stack.indexOf(dep);
        if (at >= 0) for (const node of stack.slice(at)) cycles.add(node);
      }
    }
    stack.pop();
    state.set(slug, 2);
  };
  for (const slug of edges.keys()) if (!state.has(slug)) visit(slug);
  return [...cycles].sort();
}

export const ISSUE_STATUS_LABELS: Record<DisplayStatus, string> = {
  "needs-research": "Needs Research",
  researched: "Researched",
  todo: "Todo",
  "needs-human-review": "Needs Human Review",
  "failed-gates": "Failed Gates",
  "failed-human-review": "Failed Human Review",
  blocked: "Blocked",
  "in-progress": "In Progress",
  done: "Done",
};

export type ReviewMode = "none" | "human";

/** Stable short id for an issue. New issues get random bytes; legacy issues
 * get a deterministic id derived from kind+slug so their branch name never
 * changes between reads. */
export function newIssueId(): string {
  return randomBytes(3).toString("hex");
}

export function issueId(kind: IssueKind, slug: string, existing?: string): string {
  if (existing && /^[a-z0-9]{4,12}$/i.test(existing)) return existing.toLowerCase();
  return legacyIssueId(kind, slug);
}

export function legacyIssueId(kind: IssueKind, slug: string): string {
  return createHash("sha1").update(`${kind}:${slug}`).digest("hex").slice(0, 6);
}

/** The one feature branch for an issue. */
export function issueBranchName(slug: string, id: string): string {
  return `mc/${slug}-${id}`;
}

export interface Issue {
  kind: IssueKind;
  status: IssueStatus;
  slug: string;
  /** Absolute path of the issue file. */
  path: string;
  /** Repo-relative path. */
  rel: string;
  priority: string;
  /** The `#Prompt` (what the agent should do). */
  prompt: string;
  /** Full body text. */
  body: string;
  /** Other issue slugs this one depends on. */
  depends: string[];
  /** Repo-relative files or globs this issue expects to touch. Used to
   * serialize overlapping work before it can conflict at merge time. */
  files: string[];
  /** Stable short id appended to the human slug, so branch/worktree names
   * never collide across two issues that slugify to the same text. */
  id: string;
  /** Feature branch for this issue. Generated once and reused by every run. */
  branch: string;
  /** Commit that landed the issue's work (merge commit on main). Survives
   * branch/worktree pruning and is the only reference a later run needs. */
  commit?: string;
  tags: string[];
  /** Human-provided search terms (comma-separated phrases); an exact-match override for the ranker. */
  keywords: string[];
  /** Exact central-store citations (`product/version/content/file.md#anchor`)
   * linked into any run created from this issue. */
  references: string[];
  review: ReviewMode;
  /** direct: code only; verified: code + tests. */
  verification: "direct" | "verified";
  /** Named gate commands; empty means the runner's defaults. */
  acceptance: string[];
  /** Legacy alias for acceptance. */
  verify: string[];
  /** Post-merge scripts (`script:<name> [argv…]` entries): work that
   * must always run after this issue's changes land on main, executed
   * runner-owned in declaration order. Empty unless declared. */
  post: string[];
  title: string;
}

/** The hidden directory that marks a researched idea. */
export const RESEARCHED_DIR = ".researched";

const KIND_ALIASES: Record<string, IssueKind> = {
  ideas: "ideas",
  idea: "ideas",
  features: "features",
  feature: "features",
  bugs: "bugs",
  bug: "bugs",
  references: "references",
  reference: "references",
};

export function parseKind(value: string): IssueKind | undefined {
  return KIND_ALIASES[value.toLowerCase()];
}

export function statusesForKind(kind: IssueKind): readonly IssueStatus[] {
  if (kind === "ideas") return IDEA_STATUSES;
  if (kind === "references") return REFERENCE_STATUSES;
  return ENGINEER_STATUSES;
}

function issuesRoot(layout: Layout): string {
  return join(layout.repoRoot, ISSUES_DIR);
}

/** Directory holding an issue of `kind` in `status`. */
export function issueDir(layout: Layout, kind: IssueKind, status: IssueStatus): string {
  return issueDirUnder(layout.repoRoot, kind, status);
}

/** Resolve an issue's directory inside an arbitrary root's `.machine_code`
 * tree — the local repo root or a mounted repo's root. The remote authoring
 * path reuses it so a mounted repo resolves exactly like this one. */
export function issueDirUnder(root: string, kind: IssueKind, status: IssueStatus): string {
  const issues = join(root, ISSUES_DIR);
  if (kind === "ideas") {
    if (status === "researched") return join(issues, "ideas", RESEARCHED_DIR);
    if (status === "blocked") return join(issues, "ideas", "blocked");
    return join(issues, "ideas");
  }
  return join(issues, kind, status);
}

export function ensureIssueDirs(layout: Layout): void {
  for (const kind of ISSUE_KINDS) {
    for (const status of statusesForKind(kind)) {
      mkdirSync(issueDir(layout, kind, status), { recursive: true });
    }
  }
}

/** Within-repo path guard. */
export function safeIssuePath(layout: Layout, rel: string): string | null {
  if (rel.startsWith("/") || rel.split("/").includes("..")) return null;
  const base = resolve(layout.repoRoot);
  const abs = resolve(base, rel);
  return abs === base || abs.startsWith(base + sep) ? abs : null;
}

/** Metadata keys allowed in the condensed `key: value` header. Anything else
 * (e.g. `Fix: the parser`) is body text, so a bare prompt never misparses. */
const META_KEYS = new Set(["id", "branch", "commit", "priority", "review", "tags", "keywords", "references", "depends", "files", "acceptance", "verify", "verification", "post"]);

function stripQuotes(value: string): string {
  if (value.length >= 2) {
    const first = value[0];
    if ((first === '"' || first === "'") && value[value.length - 1] === first) return value.slice(1, -1);
  }
  return value;
}

/** An external dep address: `ext:<mount>/<slug>` naming a remote issue in a
 * mounted repo (see `mounts.toml`). The mount is a repo mount with
 * a `.machine_code/` tree; the slug is that repo's (unrelated to this repo's).
 * The address must survive the parse/serialize round-trip verbatim. */
const EXTERNAL_DEP_RE = /^ext:([A-Za-z0-9-]+)\/(.+)$/;

/** True when the string is an `ext:<mount>/<slug>` external dependency. */
export function isExternalDep(dep: string): boolean {
  return EXTERNAL_DEP_RE.test(dep);
}

/** Split an external dep address into `{ mount, slug }`, or null when it is
 * not an `ext:` address. Read-only resolution against the mounted repo's
 * `.machine_code/` tree is the caller's job (never a scheduling gate). */
export function parseExternalDep(dep: string): { mount: string; slug: string } | null {
  const match = EXTERNAL_DEP_RE.exec(dep);
  return match ? { mount: match[1]!, slug: match[2]! } : null;
}

export function parseIssueFile(text: string): { front: Record<string, unknown>; body: string } {
  // Legacy `---` TOML front-matter: still reads, never written.
  const legacy = /^---\n([\s\S]*?)\n---\n?([\s\S]*)$/.exec(text);
  if (legacy) {
    let front: Record<string, unknown> = {};
    try {
      front = parse(legacy[1] ?? "") as Record<string, unknown>;
    } catch {
      front = {};
    }
    return { front, body: (legacy[2] ?? "").trim() };
  }
  // Condensed header: leading `key: value` lines for known keys, then the
  // body. No header, no blank line, no heading required.
  const lines = text.split("\n");
  const front: Record<string, unknown> = {};
  let i = 0;
  while (i < lines.length) {
    const line = lines[i] ?? "";
    if (line.trim() === "") break;
    const match = /^([A-Za-z]+)\s*:\s*(.*)$/.exec(line);
    if (!match || !META_KEYS.has(match[1]!.toLowerCase())) break;
    const key = match[1]!.toLowerCase();
    front[key] = stripQuotes((match[2] ?? "").trim());
    i += 1;
  }
  let body = lines.slice(i).join("\n").trim();
  return { front, body: body || text.trim() };
}

function toSlugs(value: unknown): string[] {
  // Filter empty entries BEFORE slugify: slugify("") is "untitled", so an
  // empty `depends:` line used to become a phantom dependency on an issue
  // named "untitled" and block every run that touched the file. A literal
  // `undefined`/`null` (written by a template or a bad tool call) is also
  // noise, not a slug.
  const raw =
    typeof value === "string"
      ? value.split(",")
      : Array.isArray(value)
        ? value.filter((entry): entry is string => typeof entry === "string")
        : [];
  return raw
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0 && !/^(undefined|null)$/i.test(entry))
    // External addresses (`ext:<mount>/<slug>`) name a remote issue in a
    // mounted repo; they must survive the parse/serialize round-trip
    // verbatim, so they skip slugification (slugify would mangle the `:` and
    // `/` into dashes). Everything else stays a local issue slug.
    .map((entry) => (isExternalDep(entry) ? entry : slugify(entry)))
    .filter(Boolean);
}

/** File footprints are paths/globs, not slugs: preserve their spelling. */
function toFiles(value: unknown): string[] {
  const raw =
    typeof value === "string"
      ? value.split(",")
      : Array.isArray(value)
        ? value.filter((entry): entry is string => typeof entry === "string")
        : [];
  return raw
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0 && !/^(undefined|null)$/i.test(entry));
}

function toReview(value: unknown): ReviewMode {
  return value === "human" ? "human" : "none";
}

function toAcceptance(front: Record<string, unknown>): string[] {
  if (typeof front.acceptance === "string") return normalizeAcceptance(front.acceptance.split(","));
  if (Array.isArray(front.acceptance)) return normalizeAcceptance(front.acceptance);
  if (typeof front.verify === "string") return normalizeAcceptance(front.verify.split(","));
  if (Array.isArray(front.verify)) return normalizeAcceptance(front.verify);
  return [];
}

/** Post-merge script entries, verbatim (command + argv tokens). Unlike
 * acceptance entries these are not gate names: no normalization beyond
 * whitespace, so argv survives the round-trip. */
function toPost(front: Record<string, unknown>): string[] {
  const raw =
    typeof front.post === "string"
      ? front.post.split(",")
      : Array.isArray(front.post)
        ? front.post.filter((entry): entry is string => typeof entry === "string")
        : [];
  return raw
    .map((entry) => entry.trim().split(/\s+/).filter(Boolean).join(" "))
    .filter((entry) => entry.length > 0 && !/^(undefined|null)$/i.test(entry));
}

/** Post-merge entries that are illegal for a kind. Empty means fine:
 * features/bugs may declare `script:<name> [argv…]` entries; ideas and
 * references never merge implementation work, so a post list on them is
 * always wrong. */
export function postScriptErrors(kind: IssueKind, post: readonly string[]): string[] {
  if (post.length === 0) return [];
  if (kind === "ideas" || kind === "references") {
    return [
      `post scripts run after a merge; a ${kind} issue never merges implementation work — move them to its features/bugs`,
    ];
  }
  return post
    .filter((entry) => !/^script:[a-z0-9][a-z0-9._-]*$/i.test(entry.trim().split(/\s+/)[0] ?? ""))
    .map(
      (entry) =>
        `${entry} is not a post script — entries must be script:<name> [argv…] (gates.toml gates belong in acceptance:)`,
    );
}

/** Drop a legacy `## Todo` section from a body so the prompt stays clean. */
function stripTodoSection(body: string): string {
  const lines = body.split("\n");
  const start = lines.findIndex((line) => /^## Todo\b/.test(line));
  if (start < 0) return body;
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i += 1) {
    if (/^## /.test(lines[i] ?? "")) {
      end = i;
      break;
    }
  }
  return [...lines.slice(0, start), ...lines.slice(end)].join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

/** One-line rendering of a prompt for picker rows and summary lists.
 * Bodies routinely span lines now (a `# heading` plus detail paragraphs);
 * collapsing keeps every row on one terminal line and every `- ` summary
 * item valid markdown. A leading `# ` marker is decoration, not content. */
export function singleLine(text: string): string {
  return text
    .replace(/\r/g, "")
    .replace(/^\s*#{1,6}\s+/, "")
    .replace(/\s+/g, " ")
    .trim();
}

function titleOf(slug: string, body: string): string {
  const heading = body.split("\n").find((line) => /^#\s+/.test(line));
  if (heading) return heading.replace(/^#+\s+/, "").trim() || slug;
  const first = body.split("\n").find((line) => line.trim().length > 0);
  if (first) return first.trim().slice(0, 80) || slug;
  return slug;
}

/** The condensed writer: `key: value` header lines only for non-defaults,
 * then the body, which is the whole prompt. No `---`, no `prompt = `. */
function serializeIssueFile(front: Record<string, unknown>, body: string): string {
  const list = (value: unknown): string =>
    Array.isArray(value)
      ? value.filter((entry): entry is string => typeof entry === "string").join(", ")
      : typeof value === "string"
        ? value
        : "";
  const lines: string[] = [];
  for (const key of ["id", "branch", "commit"] as const) {
    if (typeof front[key] === "string" && front[key]) lines.push(`${key}: ${front[key]}`);
  }
  if (typeof front.priority === "string" && front.priority && front.priority !== "medium") {
    lines.push(`priority: ${front.priority}`);
  }
  if (typeof front.review === "string" && front.review && front.review !== "none") {
    lines.push(`review: ${front.review}`);
  }
  if (front.verification === "verified") lines.push("verification: verified");
  for (const key of ["depends", "files", "tags", "acceptance", "post"] as const) {
    const value = list(front[key]);
    if (value) lines.push(`${key}: ${value}`);
  }
  if (Array.isArray(front.keywords)) {
    const kept = front.keywords.filter((entry): entry is string => typeof entry === "string").map((entry) => entry.trim()).filter(Boolean);
    if (kept.length > 0) lines.push(`keywords: ${kept.join(", ")}`);
  } else if (typeof front.keywords === "string" && front.keywords.trim()) {
    lines.push(`keywords: ${front.keywords.trim()}`);
  }
  if (Array.isArray(front.references)) {
    const kept = front.references.filter((entry): entry is string => typeof entry === "string").map((entry) => entry.trim()).filter(Boolean);
    if (kept.length > 0) lines.push(`references: ${kept.join(", ")}`);
  } else if (typeof front.references === "string" && front.references.trim()) {
    lines.push(`references: ${front.references.trim()}`);
  }
  // `verify` is the legacy alias for `acceptance`; normalize on write unless
  // `acceptance` is already set.
  if (!list(front.acceptance) && list(front.verify)) lines.push(`acceptance: ${list(front.verify)}`);
  const text = body.trim();
  return lines.length > 0 ? `${lines.join("\n")}\n\n${text}\n` : `${text}\n`;
}

/** How many gate-failure repair attempts the issue has already recorded. */
export function gateFailureAttempts(body: string): number {
  const match = /## Gate failure\s*\nAttempt:\s*(\d+)/i.exec(body);
  return match ? Number(match[1]) || 0 : 0;
}

/** Replace the issue's gate-failure section with the latest capped log. */
export function appendIssueGateFailure(abs: string, failure: string, attempt: number): void {
  const text = readFileSync(abs, "utf8");
  const { front, body } = parseIssueFile(text);
  const section = `## Gate failure\nAttempt: ${attempt}\n\n${failure.trim().slice(0, 4_000)}`;
  const lines = body.split("\n");
  const start = lines.findIndex((line) => /^## Gate failure\b/.test(line));
  if (start < 0) {
    writeFileSync(abs, serializeIssueFile(front, `${body.trimEnd()}\n\n${section}`), "utf8");
    return;
  }
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i += 1) {
    if (/^## /.test(lines[i] ?? "")) {
      end = i;
      break;
    }
  }
  lines.splice(start, end - start, ...section.split("\n"));
  writeFileSync(abs, serializeIssueFile(front, lines.join("\n")), "utf8");
}

/** Verified requires a test script; downgrade a stale verified marker. */
export function ensureIssueVerification(layout: Layout, slug: string): void {
  const issue = findIssue(layout, slug);
  if (!issue || issue.verification !== "verified" || hasRepoScript(layout, "test")) return;
  const text = readFileSync(issue.path, "utf8");
  const { front, body } = parseIssueFile(text);
  delete front.verification;
  writeFileSync(issue.path, serializeIssueFile(front, body), "utf8");
}

export function readIssue(layout: Layout, kind: IssueKind, status: IssueStatus, slug: string): Issue | null {
  return readIssueUnder(layout.repoRoot, kind, status, slug);
}

/** Read one issue from an arbitrary root's `.machine_code/issues` tree — the
 * local repo root or a mounted repo's root. The remote authoring path reuses
 * this so a mounted repo's issues read identically to this repo's. */
export function readIssueUnder(root: string, kind: IssueKind, status: IssueStatus, slug: string): Issue | null {
  const abs = join(issueDirUnder(root, kind, status), `${slug}.md`);
  if (!existsSync(abs)) return null;
  let text = "";
  try {
    text = readFileSync(abs, "utf8");
  } catch {
    return null;
  }
  const { front, body } = parseIssueFile(text);
  const storedId = typeof front.id === "string" && front.id.trim() ? front.id.trim() : undefined;
  const id = issueId(kind, slug, storedId);
  return {
    kind,
    status,
    slug,
    path: abs,
    rel: `${ISSUES_DIR}/${kind}/${status === "needs-research" ? "" : status === "researched" ? `${RESEARCHED_DIR}/` : `${status}/`}${slug}.md`.replace("//", "/"),
    priority: typeof front.priority === "string" ? front.priority : "medium",
    // The body is the prompt. `front.prompt` only exists in legacy `---` TOML
    // files, where the body is just a title.
    prompt: typeof front.prompt === "string" && front.prompt.trim() ? front.prompt : body,
    body,
    depends: toSlugs(front.depends),
    files: toFiles(front.files),
    id,
    // Legacy issues (no stored id) keep their historical `mc/<slug>` branch;
    // new issues get the collision-free `mc/<slug>-<id>` name.
    branch:
      typeof front.branch === "string" && front.branch.trim()
        ? front.branch.trim()
        : storedId
          ? issueBranchName(slug, id)
          : `mc/${slug}`,
    ...(typeof front.commit === "string" && front.commit.trim() ? { commit: front.commit.trim() } : {}),
    tags:
      typeof front.tags === "string"
        ? front.tags.split(",").map((entry) => entry.trim()).filter(Boolean)
        : Array.isArray(front.tags)
          ? front.tags.filter((entry): entry is string => typeof entry === "string")
          : [],
    // Keywords are phrases, not slugs: split on commas only, never on
    // spaces, so "Run Details" stays one term.
    keywords:
      typeof front.keywords === "string"
        ? front.keywords.split(",").map((entry) => entry.trim()).filter(Boolean)
        : Array.isArray(front.keywords)
          ? front.keywords.filter((entry): entry is string => typeof entry === "string").map((entry) => entry.trim()).filter(Boolean)
          : [],
    // References are exact store citations, never slugified.
    references:
      typeof front.references === "string"
        ? front.references.split(",").map((entry) => entry.trim()).filter(Boolean)
        : Array.isArray(front.references)
          ? front.references.filter((entry): entry is string => typeof entry === "string").map((entry) => entry.trim()).filter(Boolean)
          : [],
    review: toReview(front.review),
    verification: front.verification === "verified" ? "verified" : "direct",
    verify: toAcceptance(front),
    acceptance: toAcceptance(front),
    post: toPost(front),
    title: titleOf(slug, body),
  };
}

/** Every issue in every status directory. */
export function listIssues(layout: Layout): Issue[] {
  return listIssuesUnder(layout.repoRoot);
}

/** Every issue in any root's `.machine_code/issues` tree — the local repo
 * root or a mounted repo's root. The remote authoring path lists a mounted
 * repo identically to this one. */
export function listIssuesUnder(root: string): Issue[] {
  const out: Issue[] = [];
  const issuesDir = join(root, ISSUES_DIR);
  if (!existsSync(issuesDir)) return out;
  for (const kind of ISSUE_KINDS) {
    for (const status of statusesForKind(kind)) {
      const dir = issueDirUnder(root, kind, status);
      if (!existsSync(dir)) continue;
      let names: string[] = [];
      try {
        names = readdirSync(dir)
          .filter((name) => name.endsWith(".md"))
          .sort();
      } catch {
        names = [];
      }
      for (const name of names) {
        const issue = readIssueUnder(root, kind, status, name.replace(/\.md$/, ""));
        if (issue) out.push(issue);
      }
    }
  }
  return out;
}

/** Find an issue by slug across all kinds and statuses. */
export function findIssue(layout: Layout, slug: string): Issue | null {
  return findIssueUnder(layout.repoRoot, slug);
}

/** Find an issue by slug inside any root's `.machine_code/issues` tree. */
export function findIssueUnder(root: string, slug: string): Issue | null {
  const direct = listIssuesUnder(root).find((entry) => entry.slug === slug) ?? null;
  if (direct) return direct;
  // Hand-created files keep their raw slugs (`trade_with.md`), while every
  // CLI flag used to be slugified up front (`trade-with`) before lookup —
  // rewriting the name and then failing to find it. Try the slugified form
  // as a fallback so exact user input always resolves when it exists.
  const cleaned = slugify(slug);
  if (!cleaned || cleaned === slug) return null;
  return listIssuesUnder(root).find((entry) => entry.slug === cleaned) ?? null;
}

export interface NewIssueInput {
  kind: IssueKind;
  status?: IssueStatus;
  slug: string;
  title?: string;
  prompt: string;
  priority?: string;
  id?: string;
  branch?: string;
  depends?: string[];
  files?: string[];
  tags?: string[];
  review?: ReviewMode;
  verification?: "direct" | "verified";
  acceptance?: string[];
  verify?: string[];
  /** Post-merge script entries (`script:<name> [argv…]`). */
  post?: string[];
  keywords?: string[];
  /** Exact central-store citations linked into any run created from this issue. */
  references?: string[];
  body?: string;
}

const SCRIPT_EXTS = [".sh", ".bash", ".py", ".js", ".mjs", ".cjs"];
const MAKEFILE_NAMES = ["Makefile", "makefile", "GNUmakefile"];

/** A Makefile target counts as a runnable repo script (not a gate). */
function hasMakeTarget(root: string, name: string): boolean {
  for (const file of MAKEFILE_NAMES) {
    try {
      const text = readFileSync(join(root, file), "utf8");
      if (new RegExp(`^${name}\\s*:`, "m").test(text)) return true;
    } catch {
      // No readable Makefile.
    }
  }
  return false;
}

/** A package.json script is a runnable gate too (e.g. npm test). */
function hasPackageScript(root: string, name: string): boolean {
  try {
    const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as {
      scripts?: Record<string, unknown>;
    };
    const command = pkg.scripts?.[name];
    return typeof command === "string" && command.trim().length > 0;
  } catch {
    return false;
  }
}

/** Repo scripts are `scripts/<name>.sh` (or similar), a Makefile target, or a
 * package.json script; `script:test` gates verified runs. */
export function hasRepoScript(layout: Layout, name: string): boolean {
  return (
    hasRepoScriptIn(layout.repoRoot, name) ||
    hasRepoScriptIn(layout.repoDir, name)
  );
}

/** Issues live under .machine_code/issues/ and must never enter git history.
 * Auto-append the ignore rule once, then proceed. */
export function ensureMachineCodeIgnored(repoRoot: string): void {
  const file = join(repoRoot, ".gitignore");
  let text = "";
  try {
    if (existsSync(file)) text = readFileSync(file, "utf8");
  } catch {
    text = "";
  }
  const has = text.split("\n").some((line) => {
    const t = line.trim();
    return t === ".machine_code/" || t === ".machine_code" || t === "/.machine_code/" || t === "/.machine_code";
  });
  if (has) return;
  try {
    writeFileSync(file, `${text.replace(/\n*$/, "\n")}.machine_code/\n`, "utf8");
  } catch {
    // Best-effort; a missing rule does not block issue creation.
  }
}

/** Whether a specific root has a `scripts/<name>.<ext>` file. Used for the
 * local repo AND for a mounted repo, whose scripts live under the mount root
 * rather than a Layout. */
function hasRepoScriptIn(root: string, name: string): boolean {
  for (const ext of SCRIPT_EXTS) {
    if (existsSync(join(root, "scripts", `${name}${ext}`))) return true;
  }
  return hasMakeTarget(root, name) || hasPackageScript(root, name);
}

/**
 * Write an issue anywhere: the local repo root or a remote mount's root.
 * The body is generalized so a remote (mounted-repo) write reuses it with the
 * mount's root. Repo-script acceptance defaults examine `root`'s own scripts
 * (through `scriptRootHint`), so a mounted repo's gates resolve to ITS scripts,
 * not this repo's.
 */
export function writeIssue(
  layout: Layout,
  input: NewIssueInput,
  remote: { root: string; existsCheck?: (slug: string) => boolean } | undefined = undefined,
): Issue {
  const root = remote?.root ?? layout.repoRoot;
  const status = input.status ?? (input.kind === "ideas" ? "needs-research" : "todo");
  if (remote) {
    // Remote authoring: write under the mount; do NOT touch this repo's
    // .gitignore and do NOT default repo-script gates (the caller supplies
    // acceptance). The mount's existing issue tree owns its scripts.
    return writeIssueAt(root, input, { scriptsRoot: root });
  }
  ensureMachineCodeIgnored(layout.repoRoot);
  return writeIssueAt(root, input, { scriptsRoot: layout.repoRoot });
}

/** Shared issue-write body for local and remote roots. `scriptsRoot` selects
 * whose repository scripts resolve default acceptance gates. */
/** Repo-relative path of an issue file inside `.machine_code/`. */
function issueRelPath(root: string, abs: string): string {
  return relative(join(root, ".machine_code"), abs).split("\\").join("/");
}

/** Commit one issue file into the nested repo (fire-and-forget). */
function commitIssuePath(root: string, abs: string, message: string): void {
  scheduleCommit(root, [issueRelPath(root, abs)], message);
}

export function writeIssueAt(
  root: string,
  input: NewIssueInput,
  { scriptsRoot, commit = true }: { scriptsRoot?: string; commit?: boolean } = {},
): Issue {
  const status = input.status ?? (input.kind === "ideas" ? "needs-research" : "todo");
  if (!legalStatus(input.kind, status)) {
    throw new Error(`invalid status ${JSON.stringify(status)} for ${input.kind}`);
  }
  const slug = slugify(input.slug) || "untitled";
  const id = input.id ?? newIssueId();
  const branch = input.branch ?? issueBranchName(slug, id);
  // Ideas are research directions, not implementation slices. A `files:`
  // footprint on an idea makes the curator look like an engineer and drags
  // the whole pending feature set into an unsatisfiable `depends:` graph.
  if (input.kind === "ideas" && input.files && input.files.length > 0) {
    throw new Error(
      "an idea is not implementation-ready: remove files: — put the exact paths on the features/bugs this idea produces",
    );
  }
  let verification = input.verification ?? "direct";
  if (input.kind === "references") verification = "direct";
  if (verification === "verified" && !hasGate(scriptsRoot ?? root, "test")) verification = "direct";
  // Features and bugs carry an acceptance gate. Explicit acceptance wins;
  // otherwise use the repository's script gates. Ideas run
  // issue-curation:verify to confirm the run produced at least one
  // artifact; references run reference:verify against the central store.
  const requested = normalizeAcceptance(
    input.acceptance && input.acceptance.length > 0
      ? input.acceptance
      : input.verify && input.verify.length > 0
        ? input.verify
        : [],
  );
  const badGates = gateErrors(input.kind, requested);
  if (badGates.length > 0) throw new Error(badGates[0]!);
  const post = (input.post ?? [])
    .map((entry) => entry.trim().split(/\s+/).filter(Boolean).join(" "))
    .filter(Boolean);
  const badPost = postScriptErrors(input.kind, post);
  if (badPost.length > 0) throw new Error(badPost[0]!);
  let acceptance =
    requested.length > 0
      ? requested
      : input.kind === "ideas"
        ? ["issue-curation:verify"]
        : input.kind === "references"
          ? ["reference:verify"]
          : hasGate(scriptsRoot ?? root, "build")
            ? ["gate:build"]
            : [];
  if (verification === "verified" && hasGate(scriptsRoot ?? root, "test") && !acceptance.includes("gate:test")) {
    acceptance = [...acceptance, "gate:test"];
  }
  const front: Record<string, unknown> = {
    id,
    branch,
    ...(input.priority && input.priority !== "medium" ? { priority: input.priority } : {}),
    ...(input.depends && input.depends.length > 0 ? { depends: input.depends } : {}),
    ...(input.files && input.files.length > 0 ? { files: input.files } : {}),
    ...(input.tags && input.tags.length > 0 ? { tags: input.tags } : {}),
    ...(input.keywords && input.keywords.length > 0 ? { keywords: input.keywords } : {}),
    ...(input.references && input.references.length > 0 ? { references: input.references } : {}),
    ...(acceptance.length > 0 ? { acceptance } : {}),
    ...(post.length > 0 ? { post } : {}),
    ...(verification === "verified" ? { verification } : {}),
    ...(input.review && input.review !== "none" ? { review: input.review } : {}),
  };
  // The file is the prompt. A bare prompt needs nothing else; a title only
  // adds a heading above it. An explicit body is used as-is.
  const prompt = input.prompt.trim();
  const body = input.body?.trim()
    ? input.body.trim()
    : input.title?.trim()
      ? `# ${input.title.trim()}\n\n${prompt}`
      : prompt;
  const dir = issueDirUnder(root, input.kind, status);
  mkdirSync(dir, { recursive: true });
  const abs = join(dir, `${slug}.md`);
  writeFileSync(abs, serializeIssueFile(front, body || slug), "utf8");
  const issue = readIssueUnder(root, input.kind, status, slug);
  if (!issue) throw new Error(`failed to write issue ${slug}`);
  if (commit) commitIssuePath(root, issue.path, `Create ${input.kind.slice(0, -1)} ${slug}`);
  return issue;
}

/**
 * Write a NEW issue into a mounted repo's `.machine_code/issues/` tree — the
 * single allowed write under a readonly mount. Requires `gitRoot` and
 * `machineCodePresent` (the command layer gates this). Ownership stays with
 * the mount: no feature branch, no worktree, no push — building a remote
 * issue is a separate future slice. This is NOT a local curation change, so
 * it never calls recordChangedIssue; the caller must not record it.
 */
export function writeRemoteIssue(mountRoot: string, input: NewIssueInput): Issue {
  const status = input.status ?? (input.kind === "ideas" ? "needs-research" : "todo");
  // A mount's issues belong to that repo, never to this project's nested repo.
  return writeIssueAt(mountRoot, input, { scriptsRoot: mountRoot, commit: false });
}

/** Update just the review gate, preserving the header and body. Legacy `---`
 * files are rewritten in the condensed form on the way through. */
export function updateIssueReview(layout: Layout, slug: string, review: ReviewMode): Issue | null {
  const issue = findIssue(layout, slug);
  if (!issue) return null;
  const text = readFileSync(issue.path, "utf8");
  const { front, body } = parseIssueFile(text);
  // Migrate legacy files: their prompt lives in `front.prompt` while the body
  // is just a title. Fold the prompt back under the title once.
  let nextBody = body;
  if (typeof front.prompt === "string" && front.prompt.trim() && !nextBody.includes(front.prompt.trim())) {
    nextBody = nextBody ? `${nextBody}\n\n${front.prompt.trim()}` : front.prompt.trim();
  }
  delete front.prompt;
  front.review = review;
  writeFileSync(issue.path, serializeIssueFile(front, nextBody), "utf8");
  commitIssuePath(layout.repoRoot, issue.path, `Review ${slug} → ${review}`);
  return readIssue(layout, issue.kind, issue.status, slug);
}

/** Update the editable contents of an issue in place, preserving its identity
 * (id, branch, commit). The prompt becomes the new body; header keys are
 * replaced wholesale from the patch. Kind/status never move the file. */
export function updateIssueContents(
  layout: Layout,
  slug: string,
  patch: ContentsPatch,
): Issue | null {
  return updateIssueContentsUnder(layout.repoRoot, slug, patch);
}

/** Remote contents update: resolved against a mounted repo's `.machine_code/
 * issues` tree instead of this repo's. The command layer calls this for a
 * remote-mount issue:update and MUST NOT record a local curation change. */
export function updateRemoteIssueContents(
  mountRoot: string,
  slug: string,
  patch: ContentsPatch,
): Issue | null {
  return updateIssueContentsUnder(mountRoot, slug, patch, false);
}

/** Editable header/body fields an issue update may rewrite. */
interface ContentsPatch {
  prompt: string;
  priority?: string;
  tags?: string[];
  depends?: string[];
  files?: string[];
  acceptance?: string[];
  post?: string[];
  keywords?: string[];
  verification?: "direct" | "verified";
  review?: ReviewMode;
}

/** Contents-update body resolved against an arbitrary root's `.machine_code/
 * issues` tree — the local repo root or a mounted repo's root. */
function updateIssueContentsUnder(
  root: string,
  slug: string,
  patch: ContentsPatch,
  commit = true,
): Issue | null {
  const issue = findIssueUnder(root, slug);
  if (!issue) return null;
  const text = readFileSync(issue.path, "utf8");
  const { front } = parseIssueFile(text);
  if (patch.priority !== undefined) front.priority = patch.priority;
  if (patch.tags !== undefined) {
    if (patch.tags.length > 0) front.tags = patch.tags;
    else delete front.tags;
  }
  if (patch.depends !== undefined) {
    if (patch.depends.length > 0) front.depends = patch.depends;
    else delete front.depends;
  }
  if (patch.files !== undefined) {
    if (issue.kind === "ideas" && patch.files.length > 0) {
      throw new Error(
        "an idea is not implementation-ready: remove files: — put the exact paths on the features/bugs this idea produces",
      );
    }
    if (patch.files.length > 0) front.files = patch.files;
    else delete front.files;
  }
  if (patch.acceptance !== undefined) {
    const next = normalizeAcceptance(patch.acceptance);
    const badGates = gateErrors(issue.kind, next);
    if (badGates.length > 0) throw new Error(badGates[0]!);
    // Curation issues always carry their curation gate. An empty list would
    // let the run close without proving it produced an artifact.
    const kept =
      next.length > 0
        ? next
        : issue.kind === "ideas"
          ? ["issue-curation:verify"]
          : issue.kind === "references"
            ? ["reference:verify"]
            : [];
    if (kept.length > 0) front.acceptance = kept;
    else delete front.acceptance;
    delete front.verify;
  }
  if (patch.post !== undefined) {
    const next = patch.post
      .map((entry) => entry.trim().split(/\s+/).filter(Boolean).join(" "))
      .filter(Boolean);
    const badPost = postScriptErrors(issue.kind, next);
    if (badPost.length > 0) throw new Error(badPost[0]!);
    if (next.length > 0) front.post = next;
    else delete front.post;
  }
  if (patch.keywords !== undefined) {
    if (patch.keywords.length > 0) front.keywords = patch.keywords;
    else delete front.keywords;
  }
  if (patch.verification !== undefined) {
    if (patch.verification === "verified") front.verification = "verified";
    else delete front.verification;
  }
  if (patch.review !== undefined) front.review = patch.review;
  const body = patch.prompt.trim() || issue.body;
  writeFileSync(issue.path, serializeIssueFile(front, body), "utf8");
  if (commit) commitIssuePath(root, issue.path, `Update ${slug}`);
  return readIssueUnder(root, issue.kind, issue.status, slug);
}

/** Update durable issue metadata (commit reference, branch) without touching
 * the prompt body. Used when work lands and the branch/worktree are pruned. */
export function updateIssueMeta(
  layout: Layout,
  slug: string,
  patch: { commit?: string; branch?: string },
): Issue | null {
  return updateIssueMetaUnder(layout.repoRoot, slug, patch);
}

/** Remote metadata update: resolved against a mounted repo's `.machine_code/
 * issues` tree instead of this repo's. Caller MUST NOT record a local change. */
export function updateRemoteIssueMeta(
  mountRoot: string,
  slug: string,
  patch: { commit?: string; branch?: string },
): Issue | null {
  return updateIssueMetaUnder(mountRoot, slug, patch, false);
}

/** Metadata-update body resolved against an arbitrary root's `.machine_code/
 * issues` tree — the local repo root or a mounted repo's root. */
function updateIssueMetaUnder(
  root: string,
  slug: string,
  patch: { commit?: string; branch?: string },
  commit = true,
): Issue | null {
  const issue = findIssueUnder(root, slug);
  if (!issue) return null;
  const text = readFileSync(issue.path, "utf8");
  const { front, body } = parseIssueFile(text);
  if (patch.commit !== undefined) front.commit = patch.commit;
  if (patch.branch !== undefined) front.branch = patch.branch;
  writeFileSync(issue.path, serializeIssueFile(front, body), "utf8");
  if (commit) commitIssuePath(root, issue.path, `Record ${patch.commit ?? slug}`);
  return readIssueUnder(root, issue.kind, issue.status, slug);
}

/** Move work to another status by moving its file. */
export function moveIssue(layout: Layout, slug: string, to: IssueStatus): Issue | null {
  return moveIssueUnder(layout.repoRoot, slug, to);
}

/** Remote status move inside a mounted repo's `.machine_code/issues` tree.
 * The command layer calls this for a remote-mount issue:update and MUST NOT
 * record a local curation change. */
export function moveRemoteIssue(mountRoot: string, slug: string, to: IssueStatus): Issue | null {
  return moveIssueUnder(mountRoot, slug, to, false);
}

/** Move an issue's file between status dirs inside an arbitrary root's
 * `.machine_code/issues` tree — the local repo root or a mounted repo's root. */
function moveIssueUnder(root: string, slug: string, to: IssueStatus, commit = true): Issue | null {
  const issue = findIssueUnder(root, slug);
  if (!issue || issue.status === to) return issue;
  if (!legalStatus(issue.kind, to)) {
    throw new Error(`invalid status ${JSON.stringify(to)} for ${issue.kind} issue ${slug}`);
  }
  const dir = issueDirUnder(root, issue.kind, to);
  mkdirSync(dir, { recursive: true });
  const dest = join(dir, `${slug}.md`);
  writeFileSync(dest, readFileSync(issue.path, "utf8"), "utf8");
  const from = issue.path;
  rmSync(issue.path, { force: true });
  if (commit) {
    scheduleCommit(root, [issueRelPath(root, from), issueRelPath(root, dest)], `Move ${slug} → ${to}`);
  }
  return readIssueUnder(root, issue.kind, to, slug);
}

/** Whether `to` is a legal status for the item's kind. */
export function legalStatus(kind: IssueKind, to: string): to is IssueStatus {
  return (statusesForKind(kind) as readonly string[]).includes(to);
}

/** Upper-case tag for an issue kind, e.g. "IDEA", "FEATURE", "BUG". */
export function kindTag(kind: IssueKind): string {
  return kind === "ideas" ? "IDEA" : kind === "features" ? "FEATURE" : "BUG";
}

/** Normalize a status string into a commit-message tag: "failed-gates" → "FAILED GATES". */
export function statusTag(status: string): string {
  return status.replace(/-/g, " ").toUpperCase();
}
