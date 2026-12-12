/**
 * machine_code — navigable work hierarchy.
 *
 * Group modes over the issues tree:
 *
 *   all       repository → kind (Features/Bugs/Ideas) → issue → runs
 *   category  repository → kind → status → tag → issue → runs
 *   deps      repository → Ready/Cyclic sections → issues nested under the
 *             dependency they wait on → runs
 *
 * Status is a directory: the row set comes from `.machine_code/issues/<kind>/<status>/`.
 * The issue file is the work item; there are no packet rows.
 */
import { basename } from "node:path";
import type { RunSummary } from "../state/runs.js";
import {
  ISSUE_KIND_LABELS,
  ISSUE_KINDS,
  ISSUE_STATUS_LABELS,
  statusesForKind,
  type Issue,
  type IssueKind,
  type IssueStatus,
} from "../plan/issues.js";
import { effectiveStatus, runItemId } from "../plan/lifecycle.js";
import type { DisplayStatus } from "../plan/issues.js";
import { sortRuns } from "./status.js";

export type RunGroup = "all" | "category" | "deps";

/** Modes the TUI cycles with `g`. */
export const RUN_GROUPS: readonly RunGroup[] = ["all", "category", "deps"];

export const RUN_GROUP_LABELS: Record<RunGroup, string> = {
  all: "All",
  category: "By category",
  deps: "By dependencies",
};

/** Parse a `--group` value, accepting the pre-restructure names. */
export function parseRunGroup(value: string | undefined): RunGroup | undefined {
  if (!value) return undefined;
  if (value === "packets" || value === "plan" || value === "type" || value === "issues") return "all";
  if (value === "tag" || value === "tags") return "category";
  if (value === "deps" || value === "dependencies") return "deps";
  return (["all", "category", "deps"] as const).find((group) => group === value);
}

export type SectionTone = "feature" | "bug" | "idea" | "reference" | "other" | "category" | "status" | "untracked";

export type RunRow =
  | {
      kind: "repo";
      id: string;
      repoRoot: string;
      label: string;
      /** True while the orchestrator is active for this repo (store flag). */
      orchestrating: boolean;
      count: number;
      depth: number;
      collapsible: boolean;
      collapsed: boolean;
    }
  | {
      kind: "section";
      id: string;
      label: string;
      count: number;
      depth: number;
      collapsible: boolean;
      collapsed: boolean;
      tone: SectionTone;
      issueKind?: IssueKind;
      issueStatus?: IssueStatus;
    }
  | {
      kind: "run";
      id: string;
      run: RunSummary;
      depth: number;
      parent?: string;
    }
  | {
      kind: "issue";
      id: string;
      slug: string;
      title: string;
      itemKind: IssueKind;
      status: IssueStatus;
      /** Effective status while a run is live. */
      effective: DisplayStatus;
      priority: string;
      review: Issue["review"];
      /** Depends slugs that name an issue but are not satisfied yet; rendered as "· blocked by …". */
      blockedBy?: string[];
      /** Depends slugs that name no issue (typo, rename, deletion); rendered as "· unknown dep …". */
      unknownDeps?: string[];
      /** Deps view: true on the first row of each dependency chain; the runs-list renderer opens a gap line before it so one chain reads as one block. */
      chainStart?: boolean;
      depth: number;
      parent?: string;
      collapsible: boolean;
      collapsed: boolean;
    };

export interface RunOptions {
  runs: readonly RunSummary[];
  /** Repo root the issues tree belongs to (the cwd/preferred repo). */
  issueRepo?: string;
  /** Issues by repo root; the expandable issue tree is built per repo. */
  issuesByRepo?: Readonly<Record<string, readonly Issue[]>>;
  /** Repo roots with an active orchestrator; their repo rows show an Orchestrating… badge. */
  orchestratingRepos?: ReadonlySet<string>;
  group?: RunGroup;
  /** Explicit user collapse overrides by row id; a row not listed uses its default. */
  collapsed?: ReadonlyMap<string, boolean>;
  /** Case-insensitive substring over run fields and repository paths. */
  text?: string;
  /** Only keep work that needs a human or is in flight. */
  attentionOnly?: boolean;
  /** Put this repository first (normally the TUI cwd). */
  preferredRepo?: string;
  now?: number;
}

export interface RunIndex {
  group: RunGroup;
  rows: RunRow[];
  /** Rows a cursor can land on, including headings. */
  selectable: RunRow[];
  byRunId: Map<string, RunRow & { kind: "run" }>;
  runs: RunSummary[];
  untracked: RunSummary[];
  planning: RunSummary[];
  orphaned: RunSummary[];
  attention: number;
}

export function repoOf(run: RunSummary): string {
  return run.repoRoot || "(unknown repository)";
}

export function repoLabel(repoRoot: string): string {
  return basename(repoRoot) || repoRoot;
}

function runText(run: RunSummary): string {
  return [
    run.id,
    run.agent,
    run.mode,
    run.request,
    run.status,
    run.repoRoot,
    run.prNumber ? `pr #${run.prNumber}` : "",
    run.itemId ?? run.packetId ?? "",
    run.packetId ?? "",
  ].join(" ");
}

function statusNeedsAttention(run: RunSummary): boolean {
  return (
    run.status === "running" ||
    run.status === "awaiting_input" ||
    run.status === "blocked" ||
    run.status === "interrupted" ||
    run.status === "failed"
  );
}

const STATUS_ORDER: Array<{ status: RunSummary["status"]; label: string }> = [
  { status: "running", label: "Running" },
  { status: "awaiting_input", label: "Awaiting input" },
  { status: "blocked", label: "Blocked" },
  { status: "failed", label: "Failed" },
  { status: "interrupted", label: "Interrupted" },
  { status: "created", label: "Created" },
  { status: "completed", label: "Completed" },
  { status: "cancelled", label: "Cancelled" },
];

export function buildRunIndex(options: RunOptions): RunIndex {
  const collapsed = options.collapsed ?? new Map<string, boolean>();
  const text = options.text?.trim().toLowerCase() ?? "";
  const group = options.group ?? "all";
  const rows: RunRow[] = [];
  const byRunId = new Map<string, RunRow & { kind: "run" }>();

  // Dependency state per repo, built once per index build — the keys handler
  // rebuilds the index on every keypress, so per-row issue lookups would
  // multiply. Mirrors `unmetDepends`/`unknownDepends` (src/tasks/issue.ts) over
  // the in-memory tree: satisfied = done, or a researched idea; known = the
  // slug names an issue at all.
  const emptyDeps = { satisfied: new Set<string>(), known: new Set<string>() };
  const depsByRepo = new Map<string, { satisfied: Set<string>; known: Set<string> }>();
  for (const [repoRoot, repoIssues] of Object.entries(options.issuesByRepo ?? {})) {
    const satisfied = new Set<string>();
    const known = new Set<string>();
    for (const issue of repoIssues) {
      known.add(issue.slug);
      if (issue.status === "done" || (issue.kind === "ideas" && issue.status === "researched")) satisfied.add(issue.slug);
    }
    depsByRepo.set(repoRoot, { satisfied, known });
  }

  const attentionRuns = options.runs.filter(statusNeedsAttention);
  const baseRuns = options.attentionOnly ? attentionRuns : [...options.runs];

  const planning: RunSummary[] = [];
  const untracked: RunSummary[] = [];
  const orphaned: RunSummary[] = [];
  for (const run of baseRuns) {
    if (!runItemId(run)) untracked.push(run);
  }

  const runMatches = (run: RunSummary): boolean => {
    if (!text) return true;
    return runText(run).toLowerCase().includes(text);
  };
  const repoMatches = (repoRoot: string): boolean => !text || repoRoot.toLowerCase().includes(text);
  const visibleRun = (run: RunSummary): boolean => repoMatches(repoOf(run)) || runMatches(run);
  const visibleRuns = baseRuns.filter(visibleRun);

  const pushRun = (run: RunSummary, depth: number, parent?: string): void => {
    const row: RunRow = { kind: "run", id: `run:${run.id}`, run, depth, parent };
    rows.push(row);
    byRunId.set(run.id, row as RunRow & { kind: "run" });
  };

  const pushRuns = (list: readonly RunSummary[], depth: number, parent?: string): void => {
    for (const run of sortRuns(list, "activity")) pushRun(run, depth, parent);
  };

  const pushSection = (id: string, label: string, count: number, depth: number, tone: SectionTone, kind?: IssueKind, status?: IssueStatus): boolean => {
    if (count === 0) return false;
    // Finished work stays out of the way: done and researched sections start
    // collapsed; every other row starts expanded. `collapsed` holds only
    // user overrides, so an absent id falls back to the default.
    const byDefault = status === "done" || status === "researched";
    const isCollapsed = collapsed.get(id) ?? byDefault;
    rows.push({ kind: "section", id, label, count, depth, collapsible: true, collapsed: isCollapsed, tone, ...(kind ? { issueKind: kind } : {}), ...(status ? { issueStatus: status } : {}) });
    return !isCollapsed;
  };

  const pushRepo = (repoRoot: string, count: number): boolean => {
    const id = `repo:${repoRoot}`;
    const isCollapsed = collapsed.get(id) ?? false;
    rows.push({
      kind: "repo",
      id,
      repoRoot,
      label: repoLabel(repoRoot),
      orchestrating: options.orchestratingRepos?.has(repoRoot) ?? false,
      count,
      depth: 0,
      collapsible: true,
      collapsed: isCollapsed,
    });
    return !isCollapsed;
  };

  const pushStatusGroups = (list: readonly RunSummary[], depth: number, idPrefix: string): void => {
    for (const { status, label } of STATUS_ORDER) {
      const groupRuns = list.filter((run) => run.status === status);
      if (groupRuns.length === 0) continue;
      const id = `${idPrefix}:${status}`;
      if (!pushSection(id, label, groupRuns.length, depth, "status")) continue;
      pushRuns(groupRuns, depth + 1, id);
    }
  };

  const RANK: Record<DisplayStatus, number> = {
    "needs-research": 0,
    researched: 1,
    todo: 0,
    "in-progress": 1,
    "needs-human-review": 1,
    "failed-gates": 2,
    "failed-human-review": 2,
    blocked: 2,
    done: 3,
  };

  const pushWorkTree = (repoRoot: string, repoRuns: readonly RunSummary[], depth: number): void => {
    const issues = options.issuesByRepo?.[repoRoot] ?? [];
    const runsByItem = new Map<string, RunSummary[]>();
    for (const run of repoRuns) {
      const itemId = runItemId(run);
      if (!itemId) continue;
      const list = runsByItem.get(itemId) ?? [];
      list.push(run);
      runsByItem.set(itemId, list);
    }
    const lastActivity = (issue: Issue): number => {
      let latest = 0;
      for (const run of runsByItem.get(issue.slug) ?? []) {
        const t = new Date(run.lastActivityAt ?? run.startedAt).getTime();
        if (Number.isFinite(t) && t > latest) latest = t;
      }
      return latest;
    };
    const sortIssues = (list: readonly Issue[]): Issue[] =>
      [...list].sort((a, b) => {
        const aStatus = effectiveStatus(a, repoRuns.filter((r) => runItemId(r) === a.slug));
        const bStatus = effectiveStatus(b, repoRuns.filter((r) => runItemId(r) === b.slug));
        const rank = RANK[aStatus] - RANK[bStatus];
        if (rank !== 0) return rank;
        // Done and researched are terminal: list the most recently active first.
        if (aStatus === "done" || aStatus === "researched") {
          const byActivity = lastActivity(b) - lastActivity(a);
          if (byActivity !== 0) return byActivity;
        }
        return a.slug.localeCompare(b.slug);
      });
    const pushIssue = (issue: Issue, issueDepth: number, parentId: string, chainStart = false): void => {
      const related = runsByItem.get(issue.slug) ?? [];
      const id = `issue:${issue.kind}:${issue.slug}`;
      const isCollapsed = collapsed.get(id) ?? false;
      const deps = depsByRepo.get(repoRoot) ?? emptyDeps;
      const blockedBy = issue.depends.filter((dep) => dep !== issue.slug && deps.known.has(dep) && !deps.satisfied.has(dep));
      const unknownDeps = issue.depends.filter((dep) => dep !== issue.slug && !deps.known.has(dep));
      rows.push({
        kind: "issue",
        id,
        slug: issue.slug,
        title: issue.title,
        itemKind: issue.kind,
        status: issue.status,
        effective: effectiveStatus(issue, repoRuns),
        priority: issue.priority,
        review: issue.review,
        blockedBy,
        unknownDeps,
        chainStart,
        depth: issueDepth,
        parent: parentId,
        collapsible: related.length > 0,
        collapsed: isCollapsed,
      });
      if (isCollapsed || related.length === 0) return;
      pushRuns(sortRuns(related, "activity"), issueDepth + 1, id);
    };
    const toneFor = (kind: IssueKind): SectionTone =>
      kind === "features" ? "feature" : kind === "bugs" ? "bug" : kind === "ideas" ? "idea" : kind === "references" ? "reference" : "other";

    if (group === "all") {
      // All: kind → status → issue (no category).
      for (const kind of ISSUE_KINDS) {
        const kindId = `kind:${repoRoot}:${kind}`;
        const list = issues.filter((issue) => issue.kind === kind);
        if (list.length === 0) continue;
        if (!pushSection(kindId, ISSUE_KIND_LABELS[kind], list.length, depth, toneFor(kind), kind)) continue;
        const byStatus = new Map<IssueStatus, Issue[]>();
        for (const issue of list) {
          const entry = byStatus.get(issue.status) ?? [];
          entry.push(issue);
          byStatus.set(issue.status, entry);
        }
        const order = statusesForKind(kind);
        const sorted = [...byStatus.entries()].sort((a, b) => order.indexOf(a[0]) - order.indexOf(b[0]));
        for (const [status, entries] of sorted) {
          if (entries.length === 0) continue;
          const id = `${kindId}:${status}`;
          if (!pushSection(id, ISSUE_STATUS_LABELS[status], entries.length, depth + 1, "status", kind, status)) continue;
          for (const issue of sortIssues(entries)) pushIssue(issue, depth + 2, id);
        }
      }
    } else if (group === "category") {
      // By category: kind → status → category → issue.
      for (const kind of ISSUE_KINDS) {
        const kindList = issues.filter((issue) => issue.kind === kind);
        if (kindList.length === 0) continue;
        const kindId = `kind:${repoRoot}:${kind}`;
        if (!pushSection(kindId, ISSUE_KIND_LABELS[kind], kindList.length, depth, toneFor(kind), kind)) continue;
        const byStatus = new Map<IssueStatus, Issue[]>();
        for (const issue of kindList) {
          const entry = byStatus.get(issue.status) ?? [];
          entry.push(issue);
          byStatus.set(issue.status, entry);
        }
        const order = statusesForKind(kind);
        const sorted = [...byStatus.entries()].sort((a, b) => order.indexOf(a[0]) - order.indexOf(b[0]));
        for (const [status, entries] of sorted) {
          if (entries.length === 0) continue;
          const statusId = `${kindId}:${status}`;
          if (!pushSection(statusId, ISSUE_STATUS_LABELS[status], entries.length, depth + 1, "status", kind, status)) continue;
          // Within each status, group by tag.
          const byTag = new Map<string, Issue[]>();
          for (const issue of entries) {
            const tag = issue.tags[0] ?? "Untagged";
            const list = byTag.get(tag) ?? [];
            list.push(issue);
            byTag.set(tag, list);
          }
          for (const [tag, list] of [...byTag.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
            const tagId = `${statusId}:tag:${tag}`;
            if (!pushSection(tagId, tag, list.length, depth + 2, "category")) continue;
            for (const issue of sortIssues(list)) pushIssue(issue, depth + 3, tagId);
          }
        }
      }
    } else if (group === "deps") {
      // By dependencies: ready work first, then blocked issues nested under
      // the dependency they wait on. Blocked rows indent two steps per hop
      // (+2 vs the +1 sibling step elsewhere) so nesting reads as blocked-on
      // rather than as a sibling, and each chain root carries `chainStart`
      // so the renderer opens a gap line between one chain and the next. No
      // kind or status headers — dependency chains cross kinds, and a row
      // duplicated into two kind sections would fold from two row ids. Done
      // issues and researched ideas are satisfied dependencies, so this view
      // holds outstanding work only.
      const deps = depsByRepo.get(repoRoot) ?? emptyDeps;
      const outstanding = issues.filter((issue) => !deps.satisfied.has(issue.slug));
      // First unmet dependency, using the same known-and-unsatisfied filter
      // the row suffix renders as "blocked by". An unknown slug cannot nest,
      // so an issue whose deps are all unknown stays in Ready with its
      // unknown-dep marker. A known unmet dep is outstanding itself, so the
      // parent row always exists in this view.
      const parentOf = new Map<string, string>();
      for (const issue of outstanding) {
        const dep = issue.depends.find((candidate) => candidate !== issue.slug && deps.known.has(candidate) && !deps.satisfied.has(candidate));
        if (dep) parentOf.set(issue.slug, dep);
      }
      // A chain that loops back through the issue itself cannot nest under
      // its dependency; those issues land in the Cyclic section. The walk
      // stops on any revisit, so cyclic data renders instead of hanging.
      const cyclic = new Set<string>();
      for (const issue of outstanding) {
        const seen = new Set<string>([issue.slug]);
        let current = parentOf.get(issue.slug);
        while (current && !seen.has(current)) {
          seen.add(current);
          current = parentOf.get(current);
        }
        if (current === issue.slug) cyclic.add(issue.slug);
      }
      for (const slug of cyclic) parentOf.delete(slug);
      const childrenOf = new Map<string, Issue[]>();
      const ready: Issue[] = [];
      const cyclicList: Issue[] = [];
      for (const issue of outstanding) {
        const parent = parentOf.get(issue.slug);
        if (parent) {
          const list = childrenOf.get(parent) ?? [];
          list.push(issue);
          childrenOf.set(parent, list);
        } else if (cyclic.has(issue.slug)) cyclicList.push(issue);
        else ready.push(issue);
      }
      const pushDepTree = (issue: Issue, issueDepth: number, parentId: string, chainStart: boolean): void => {
        pushIssue(issue, issueDepth, parentId, chainStart);
        for (const child of sortIssues(childrenOf.get(issue.slug) ?? [])) {
          pushDepTree(child, issueDepth + 2, `issue:${issue.kind}:${issue.slug}`, false);
        }
      };
      const readyId = `deps:ready:${repoRoot}`;
      if (pushSection(readyId, "Ready", ready.length, depth, "status")) {
        for (const issue of sortIssues(ready)) pushDepTree(issue, depth + 1, readyId, true);
      }
      const cyclicId = `deps:cyclic:${repoRoot}`;
      if (pushSection(cyclicId, "Cyclic", cyclicList.length, depth, "status")) {
        for (const issue of sortIssues(cyclicList)) pushDepTree(issue, depth + 1, cyclicId, true);
      }
    }

    const free = repoRuns.filter((run) => !runItemId(run));
    // Question runs are readonly, terminal, and answer-only — give them their
    // own section so they stay distinct from regular orphaned runs below.
    const questions = free.filter((run) => run.question === true);
    const untrackedOnly = free.filter((run) => run.question !== true);
    const questionsId = `questions:${repoRoot}`;
    if (pushSection(questionsId, "Questions", questions.length, depth, "untracked")) {
      pushRuns(questions, depth + 1, questionsId);
    }
    const untrackedId = `untracked:${repoRoot}`;
    if (pushSection(untrackedId, "Untracked runs", untrackedOnly.length, depth, "untracked")) {
      pushRuns(untrackedOnly, depth + 1, untrackedId);
    }
  };

  const workGroup = group === "all" || group === "category" || group === "deps";
  const repoNames = [
    ...new Set([
      ...baseRuns.map(repoOf),
      ...(workGroup && options.issueRepo ? [options.issueRepo] : []),
    ]),
  ];
  const preferred = options.preferredRepo;
  repoNames.sort((a, b) => {
    if (preferred) {
      if (a === preferred && b !== preferred) return -1;
      if (b === preferred && a !== preferred) return 1;
    }
    return a.localeCompare(b);
  });

  for (const repoRoot of repoNames) {
      const repoRuns = baseRuns.filter((run) => repoOf(run) === repoRoot && visibleRun(run));
      if (repoRuns.length === 0 && !(workGroup && options.issueRepo === repoRoot)) continue;
      if (!pushRepo(repoRoot, repoRuns.length)) continue;
      // Every repo gets the expandable issue tree; pushWorkTree also renders
      // untracked runs beneath it.
      pushWorkTree(repoRoot, repoRuns, 1);
    }

  return {
    group,
    rows,
    selectable: rows,
    byRunId,
    runs: visibleRuns,
    untracked: sortRuns(untracked, "activity"),
    planning: sortRuns(planning, "activity"),
    orphaned: sortRuns(orphaned, "activity"),
    attention: attentionRuns.length,
  };
}

/**
 * Rows that stay bright while the cursor sits on an issue or run.
 */
export function focusRowIds(rows: readonly RunRow[], selected: RunRow | undefined): Set<string> | null {
  if (!selected || (selected.kind !== "issue" && selected.kind !== "run")) return null;
  const byId = new Map(rows.map((row) => [row.id, row] as const));
  const focus = new Set<string>([selected.id]);

  const ancestorsOf = (row: RunRow & { parent?: string }): RunRow[] => {
    const out: RunRow[] = [];
    const seen = new Set<string>();
    let parent = row.parent;
    while (parent && !seen.has(parent)) {
      seen.add(parent);
      const candidate = byId.get(parent);
      if (!candidate) break;
      out.push(candidate);
      parent = "parent" in candidate ? candidate.parent : undefined;
    }
    return out;
  };

  const selectedParent = "parent" in selected ? selected.parent : undefined;
  for (const ancestor of ancestorsOf(selected)) focus.add(ancestor.id);
  for (const row of rows) {
    if (row.kind !== "run" && row.kind !== "issue") continue;
    if (row.parent === selectedParent) focus.add(row.id);
  }
  for (const row of rows) {
    if (row.kind !== "run") continue;
    if (row.parent === selected.id) focus.add(row.id);
  }
  return focus;
}

/** Next/previous cursor row. Section headings are normal cursor stops. */
export function moveSelection(index: number, delta: number, selectable: readonly RunRow[]): number {
  if (selectable.length === 0) return 0;
  return Math.max(0, Math.min(selectable.length - 1, index + delta));
}

export function runOf(row: RunRow | undefined): RunSummary | undefined {
  return row?.kind === "run" ? row.run : undefined;
}
