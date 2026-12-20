/**
 * machine_code — TUI.
 *
 * Four durable pages (runs, models, spend, settings) plus focused
 * detail/composer screens. The frame contract is unchanged: exactly `rows`
 * lines, two header lines, two footer lines, content clipped to the middle.
 *
 * The TUI wraps the CLI's file/CLI primitives rather than inventing a second
 * source of truth. Every s.screen is derived from run summaries, the issue
 * catalog, the catalogue, config, and the spend ledger on each refresh.
 */
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { layout, type Layout } from "./paths.js";
import { defaultAcceptance } from "./tui/screens/issue-composer/keys.js";
import { findIssue, humanRunnableIssue, listIssues, moveIssue, updateIssueContents, writeIssue, type Issue } from "./plan/issues.js";
import { effectiveStatus } from "./plan/lifecycle.js";
import { orchestratorCounters } from "./orchestration/scheduler.js";
import { readOrchestratorState, type OrchestratorSettings } from "./orchestration/store.js";
import { createOrchestratorLoop } from "./orchestration/loop.js";
import { isPidAlive, listAllRuns, listProjects, readRun, sendControl, type RunSummary } from "./state/runs.js";
import { pendingQuestions, readInbox } from "./state/question.js";
import { injectPrompt } from "./state/transcript.js";
import { issueToTaskPacket } from "./tasks/issue.js";
import { resolveGates } from "./verify.js";
import { headerCounts } from "./tui/status.js";
import { buildRunIndex, focusRowIds, type RunRow } from "./tui/runs.js";
import { createTuiState, type NewRunSeed, type NewRunState, type Page, type RunDetail } from "./tui/state.js";
import { renderDeleteConfirm } from "./tui/screens/delete.js";
import { refreshIssueBranch, renderIssue } from "./tui/screens/issue.js";
import { policyWeightsFor, renderModelDetail, renderModelsList } from "./tui/screens/models.js";
import { renderAnswer } from "./tui/screens/answer.js";
import { TABS, renderFooterRows, renderHeader, rightHeaderPath } from "./tui/screens/chrome.js";
import { renderComposer } from "./tui/screens/composer/composer.js";
import { handleAnswerKeys } from "./tui/screens/answer-keys.js";

import { handlePromptKeys } from "./tui/screens/prompt-keys.js";
import { handleDeleteKeys } from "./tui/screens/delete-keys.js";
import { handleIssueKeys } from "./tui/screens/issue-keys.js";
import { handleSettingsKeys } from "./tui/screens/settings-keys.js";
import { handleSpendKeys } from "./tui/screens/spend-keys.js";
import { handleOrchestrateKeys } from "./tui/screens/orchestrate-keys.js";
import { renderOrchestrate } from "./tui/screens/orchestrate.js";
import type { KeyServices } from "./tui/screens/keys.js";
import { handleModelKeys, handleModelsListKeys } from "./tui/screens/models-keys.js";
import { handleRunsListKeys } from "./tui/screens/runs-list-keys.js";
import { handleComposerKeys } from "./tui/screens/composer/keys.js";
import { renderIssueComposer } from "./tui/screens/issue-composer/composer.js";
import { handleIssueComposerKeys } from "./tui/screens/issue-composer/keys.js";
import { handleRunKeys } from "./tui/screens/run-detail/keys.js";

import { renderPrompt } from "./tui/screens/prompt.js";
import { renderRunDetail } from "./tui/screens/run-detail/run-detail.js";
import { renderRunsList } from "./tui/screens/runs-list.js";
import { renderSettings } from "./tui/screens/settings.js";
import { renderSpend } from "./tui/screens/spend.js";
import { ALT, ALT_L, background, C, CLEAR_BELOW, command, R, Y, D, fit, G, GR, HIDE, HOME, isGenericTaskRequest, joinCommands, modelReasonLabel, modelReasonRank, type ModelPickerEntry, printable, resolveTheme, sanitizeLine, SHOW, splitKeys, SYNC_OFF, SYNC_ON, WRAP_OFF, WRAP_ON } from "./tui/format.js";
import { buildSettings } from "./tui/settings.js";
import { forkSettingsFromRun } from "./tui/fork.js";
import { loadMachineConfig, CAPABILITY_AXES, type MachineConfig } from "./config.js";
import { axisWeights, capabilityFit, effectiveCallCost, estimateTokens, modelStatus, pickWithContext, resolveSelectionContext } from "./select.js";

import { loadAvailability } from "./availability.js";
import { toolSchemaChars } from "./tools/schema.js";
import { AGENT_NAMES, agentDef, normalizeAgentName, roleSkillPresets } from "./agents.js";
import { AMBIGUITY_MODES, resolveAgent, resolveAgentConfig } from "./agents/config.js";
import { createModelsCollection, providerStatuses } from "./models.js";
import { fundedProviderIds, isLocalProviderID } from "./data.js";
import { loadCatalogue } from "./catalogue/load.js";
import { filterModels } from "./catalogue/query.js";
import type { CatalogueDocument, CatalogueRow } from "./catalogue/types.js";
import { previewContext, type ContextPreview } from "./context/preview.js";
import { contextBudget } from "./context/budget.js";
import { defaultSkillsFor, parseArtifactReferences } from "./context/references.js";
import { changeFileDiff, changesFor, type ChangeSummary } from "./report/run.js";
import { readCachedMap } from "./map/deterministic.js";
import { suggestHints, type FileHint } from "./map/suggest.js";
import { cachedServerAvailable, warmServerAvailability } from "./lsp/index.js";
import { ensureMetaRepo, metaRepoInfo, metaRepoToken } from "./meta-repo.js";

/* Terminal primitives live in ./tui/format.js; imported above. */




const NEW_RUN_AGENTS = [...AGENT_NAMES];

/** MinFit cycle bounds on the new-run page: `f` adds 0.25 and wraps at max. */
const MIN_FIT_MIN = 4;
const MIN_FIT_MAX = 8.5;
const MIN_FIT_STEP = 0.25;




interface ChangesCache {
  runId: string;
  at: number;
  data: ChangeSummary;
}

/* Pure formatting helpers live in ./tui/format.js; mapStatusTokens stays here (filesystem/LSP). */

/** Compact codebase-index health tokens for bottom footers. */
function mapStatusTokens(root: string): string[] {
  const mapCached = existsSync(join(root, ".machine_code", "local", "cache", "map.json"));
  // Render-time must never spawn/scan for a binary: the availability cache is
  // warmed asynchronously at startup, so a cold LSP probe cannot stall draw.
  const lspReady = cachedServerAvailable("typescript");
  return [
    `${mapCached ? G : Y}MAP${mapCached ? "✓" : "✗"}${R}`,
    lspReady === undefined
      ? `${GR}LSP?${R}`
      : `${lspReady ? G : GR}LSP${lspReady ? "✓" : "✗"}${R}`,
  ];
}


/* ------------------------------------------------------------------ app */

export async function runTui(): Promise<void> {
  const l = layout();
  mkdirSync(l.localDir, { recursive: true });

  // The footer token is read synchronously so the first frame never waits on
  // git or the network; bootstrap (which may create the sibling repo) runs
  // after the TUI is live and redraws when it finishes.
  let configToken = metaRepoToken(metaRepoInfo(l).state);

  // Fold fresh provider listings into the catalogue file so the model picker
  // reflects added/removed models without a manual refresh. Best-effort and
  // silent: the picker reads whatever is on disk either way.
  try {
    const [{ createModelsCollection }, { loadProviderDefinitions }] = await Promise.all([
      import("./models.js"),
      import("./data.js"),
    ]);
    const models = createModelsCollection();
    const dynamic = Object.entries(loadProviderDefinitions())
      .filter(([, def]) => def.discovery === "openai-compatible" || def.discovery === "ollama")
      .map(([id]) => id);
    if (dynamic.length > 0) await models.refresh({ allowNetwork: true, providers: dynamic });
    const { reconcileCatalogue } = await import("./catalogue/reconcile.js");
    const { providerFetchOk } = await import("./models/providers.js");
    await reconcileCatalogue(l, models, (id) => providerFetchOk(id));
  } catch {
    // discovery/reconcile failures leave the cached catalogue in place
  }

  // Eagerly build the repo map so the composer shows Files and Docs content
  // on first load instead of after the first run. Best-effort and silent.
  const { buildRepoMap } = await import("./map/deterministic.js");
  buildRepoMap(l.repoRoot).catch(() => {});

  const s = createTuiState(l.repoRoot);

  const stdin = process.stdin;
  stdin.setRawMode?.(true);
  stdin.resume();
  stdin.setEncoding("utf8");
  process.stdout.write(ALT + HIDE);

  let refreshTimer: ReturnType<typeof setInterval> | null = null;
  const cleanup = () => {
    if (refreshTimer) clearInterval(refreshTimer);
    stdin.setRawMode?.(false);
    process.stdout.write(SYNC_OFF + SHOW + ALT_L);
  };
  process.on("SIGINT", () => { cleanup(); process.exit(130); });
  process.on("SIGTERM", () => { cleanup(); process.exit(0); });

  const notify = (message: string) => {
    s.toast = message;
    s.toastAt = Date.now();
  };

  /**
   * Acceptance gate commands the run's attached issue proves at close
   * (gate:build, gate:test, ...), resolved exactly as the runner resolves
   * them before finishing. Cached briefly like the changes summary:
   * findRunDetail runs every draw tick and findIssue re-reads every issue
   * file, so the scan must not repeat each frame.
   */
  let gatesCache: { runId: string; at: number; commands: string[] } | null = null;
  const acceptanceGatesFor = (runLayout: Layout, summary: RunSummary): string[] => {
    if (gatesCache && gatesCache.runId === summary.id && Date.now() - gatesCache.at < 4_000) {
      return gatesCache.commands;
    }
    const issue = summary.itemId ? findIssue(runLayout, summary.itemId) : null;
    const commands = issue ? resolveGates(issueToTaskPacket(issue)).map((gate) => gate.command) : [];
    gatesCache = { runId: summary.id, at: Date.now(), commands };
    return commands;
  };

  const findRunDetail = (id: string): RunDetail | null => {
    const local = readRun(l, id);
    if (local) return { layout: l, summary: local.summary, events: local.events, dir: join(l.runsDir, id), acceptanceGates: acceptanceGatesFor(l, local.summary) };
    for (const project of listAllRuns(l.home).map((run) => run.repoRoot)) {
      if (!project) continue;
      const rl = layout(project);
      const found = readRun(rl, id);
      if (found) return { layout: rl, summary: found.summary, events: found.events, dir: join(rl.runsDir, id), acceptanceGates: acceptanceGatesFor(rl, found.summary) };
    }
    return null;
  };

  const openEditor = (file: string | null | undefined) => {
    if (!file) { notify("no file source for this setting"); return; }
    const editor = process.env.EDITOR || process.env.VISUAL;
    if (!editor) { notify(file); return; }
    stdin.setRawMode?.(false);
    process.stdout.write(SYNC_OFF + SHOW + ALT_L);
    let status: number | null = null;
    try {
      const result = spawnSync(editor, [file], { stdio: "inherit", shell: false });
      status = result.status;
    } catch {
      notify(`could not launch editor: ${editor}`);
    }
    process.stdout.write(ALT + HIDE);
    stdin.setRawMode?.(true);
    stdin.resume();
    if (status !== null) notify(status === 0 ? `edited ${basename(file)}` : `editor exited ${status}`);
  };

  const launch = (args: string[], repoRoot = l.repoRoot, trackJump = true) => {
    const cliPath = fileURLToPath(new URL("./cli.js", import.meta.url));
    try {
      // Pipe the child's stderr (capped) instead of ignoring it: a child that
      // dies before writing any run record would otherwise leave the run
      // screen waiting forever with no explanation. The pipe is drained
      // continuously so output can never block the child.
      const child = spawn(process.execPath, [cliPath, ...args], {
        cwd: repoRoot,
        detached: true,
        stdio: ["ignore", "ignore", "pipe"],
        env: process.env,
      });
      child.unref();
      s.pendingRunStderr = "";
      s.pendingRunWarned = false;
      // Direct starts jump to the new run when its record appears. Backend
      // starts (the orchestrator spawning one run per issue) must not jump —
      // the screen would yank focus mid-typing.
      if (trackJump) s.pendingRunAt = Date.now();
      child.stderr?.on("data", (chunk: Buffer) => {
        s.pendingRunStderr = `${s.pendingRunStderr}${chunk.toString()}`.slice(-8_192);
      });
      const stopPendingWatch = (): void => {
        if (s.pendingRunAt > 0) s.pendingRunAt = 0;
        if (s.pendingFastTimer) {
          clearInterval(s.pendingFastTimer);
          s.pendingFastTimer = null;
        }
      };
      child.on("error", (error) => {
        if (!trackJump) {
          notify(`run child failed to spawn: ${error.message}`);
          return;
        }
        if (s.pendingRunAt === 0) return;
        stopPendingWatch();
        s.pendingRunStderr = `run child failed to spawn: ${error.message}`;
        notify(`run child failed to spawn: ${error.message}`);
      });
      // The child CLI validates the request (issue existence, agent/kind,
      // depends, same-file conflicts) and can exit before any run record
      // exists. Report the exit with the child's own stderr tail so the user
      // sees why the run did not start. Once the record is picked up
      // (pendingRunAt cleared) run-screen failures belong to the run detail.
      child.on("exit", (code) => {
        if (!trackJump) {
          if (code !== 0 && code !== null) notify(`background run child exited ${code}`);
          return;
        }
        if (s.pendingRunAt === 0) return;
        stopPendingWatch();
        const tail = s.pendingRunStderr.trim().split("\n").filter(Boolean).slice(-6).join("\n");
        if (code === 0 || code === null) {
          s.pendingRunStderr = "run child exited cleanly but no run record appeared.";
          notify("run child exited without creating a run record");
          return;
        }
        if (!tail) s.pendingRunStderr = `run child exited ${code} with no output.`;
        notify(`run child exited ${code}${tail ? `: ${tail.slice(0, 300)}` : ""}`);
      });
      return true;
    } catch (error) {
      notify(error instanceof Error ? error.message : String(error));
      return false;
    }
  };

  const defaultNewRun = (): NewRunState => {
    const agent = "architect";
    return {
      agent,
      approval: "human",
      ambiguity: "ambiguous",
      tier: "paid",
      tier2: "none",
      // No explicit floor: the run enforces the agent's own configured
      // minFit. `f` sets an explicit override when you want one.
      minFit: undefined,
      floors: "role",
      kind: "features",
      priority: "medium",
      tags: [],
      prompt: "",
    };
  };

  s.newrun = defaultNewRun();

  /** Roles that isolate in a worktree and expose the verify switch. */
  const agentIsolates = (agent: string): boolean => agent === "engineer";

  const resetNewRunUi = () => {
    s.newRunInsert = false;
    s.newRunCursor = 0;
    s.newRunColon = false;
    s.newRunContextTab = 0;
    s.newRunContextItem = 0;
    s.newRunContextItemKey = null;
    s.newRunContextFilter = "";
    s.newRunContextFiltering = false;
    s.newRunSkillModes.clear();
    s.newRunContextExcluded.clear();
    s.newRunContextIncluded.clear();
    s.newRunIssueMode = "primary";
    s.newRunSortMode = "default";
    s.newRunPreviewCache = null;
    s.newRunParentId = null;
    s.modelPick = null;
    s.modelPickSel = 0;
    s.modelPickText = "";
    s.modelPickEntries = [];
    s.itemPick = null;
    s.itemPickSel = 0;
    s.itemPickText = "";
  };

  const startNewRun = (itemSlug?: string, repoRoot = l.repoRoot, seed?: NewRunSeed) => {
    const previous = s.newrun;
    s.newRunRepo = repoRoot;
    const slug = itemSlug ?? seed?.item;
    const issue = slug ? findIssue(layout(repoRoot), slug) : undefined;
    // Only an actionable issue may be the run's work item. The CLI makes one
    // exception: a human who names a blocked issue explicitly wants a retry
    // (the orchestrator never re-dispatches blocked issues on its own). Honor
    // that here too, instead of silently turning the issue into context.
    // Every caller — issue page, runs list, a run row — funnels through here.
    const blocked = issue?.status === "blocked";
    const actionableIssue = issue && humanRunnableIssue(issue);
    if (blocked && issue?.kind === "ideas") {
      // An architect run requires needs-research; unblock first so the human's
      // retry is actually runnable instead of rejected by the CLI gate.
      moveIssue(layout(repoRoot), issue.slug, "needs-research");
      notify(`${issue.slug} unblocked → needs-research`);
    }
    const attached = actionableIssue ? slug : undefined;
    // An issue is the work item and always decides the agent (ideas→architect,
    // references→reference, features/bugs→engineer). A seed agent must never
    // override that: a question/sudo seed on a bug was how a feature run got
    // issue-creation ability and answered that a bug did not exist.
    const issueAgent = issue
      ? issue.kind === "ideas"
        ? "architect"
        : issue.kind === "references"
          ? "reference"
          : "engineer"
      : undefined;
    const preferredAgent = issueAgent ?? seed?.agent ?? previous.agent;
    s.newrun = {
      ...defaultNewRun(),
      ...(preferredAgent ? { agent: preferredAgent } : {}),
      ...(attached ? { item: attached } : {}),
    };
    if (seed?.prompt) s.newrun.prompt = seed.prompt;
    // Only work being started pre-fills its objective. A referenced finished
    // issue must not silently copy its old prompt into a new run.
    else if (actionableIssue) s.newrun.prompt = issue!.prompt || issue!.slug || "";
    resetNewRunUi();
    // The issue file is the objective and is always explicit context.
    if (issue) s.newRunContextIncluded.add(`issue:${issue.rel}`);
    // An issue with `references:` metadata (or an mc:context block) auto-attaches
    // those store citations plus the skill body that reads them. This mirrors
    // the CLI backstop in run.ts so the composer shows and previews them
    // instead of silently adding them at launch.
    const cited = new Set<string>();
    for (const ref of issue?.references ?? []) cited.add(ref);
    try {
      for (const ref of parseArtifactReferences(issue?.body ?? "").references) cited.add(ref);
    } catch {
      // Unparsable block: the CLI warns at build; the composer stays clean.
    }
    for (const citation of cited) s.newRunContextIncluded.add(`reference:${citation}`);
    if (cited.size > 0 && !s.newRunSkillModes.has("reference")) s.newRunSkillModes.set("reference", "include");
    // A non-actionable issue seeded as the item becomes context instead.
    if (issue && !actionableIssue) {
      s.newRunContextIncluded.add(`issue:${issue.rel}`);
      notify(`${issue.slug} is ${issue.status} — added as reference context`);
    }
    // Pre-selected reference issues (e.g. a done issue as context to rework).
    for (const refSlug of seed?.references ?? []) {
      const ref = refSlug ? findIssue(layout(repoRoot), refSlug) : undefined;
      if (ref) s.newRunContextIncluded.add(`issue:${ref.rel}`);
    }
    for (const name of seed?.skills ?? []) s.newRunSkillModes.set(name, "include");
    s.screen = "newrun";
  };

  const startNewIssue = (repoRoot = l.repoRoot, seedSlug?: string) => {
    s.newIssueRepo = repoRoot;
    s.newIssueEdit = null;
    s.newIssue = {
      kind: "features",
      priority: "medium",
      acceptance: defaultAcceptance("features", "direct"),
      tags: "",
      depends: "",
      files: "",
      keywords: "",
      allow: "",
      post: "",
      verification: "direct",
      review: "none",
      prompt: "",
    };
    if (seedSlug) {
      const seed = findIssue(layout(repoRoot), seedSlug);
      if (seed) {
        const kind = (seed.kind === "ideas" || seed.kind === "features" || seed.kind === "bugs" || seed.kind === "references" ? seed.kind : "features") as "ideas" | "features" | "bugs" | "references";
        const priority = (seed.priority === "low" || seed.priority === "medium" || seed.priority === "high" ? seed.priority : "medium") as "low" | "medium" | "high";
        const verification = (kind === "ideas" || kind === "references" ? "direct" : seed.verification === "verified" ? "verified" : "direct") as "direct" | "verified";
        s.newIssue = {
          kind,
          priority,
          acceptance: (seed.acceptance ?? []).join(", ") || defaultAcceptance(kind, verification),
          tags: (seed.tags ?? []).join(", "),
          depends: (seed.depends ?? []).join(", "),
          files: (seed.files ?? []).join(", "),
          keywords: (seed.keywords ?? []).join(", "),
          allow: (seed.allow ?? []).join(", "),
          post: (seed.post ?? []).join(", "),
          verification,
          review: seed.review === "human" ? "human" : "none",
          prompt: seed.prompt ?? "",
        };
      }
    }
    s.newIssueInsert = false;
    s.newIssueConfirm = false;
    s.newIssueCursor = 0;
    s.newIssueColon = false;
    s.newIssueFieldEdit = null;
    s.newIssueFieldUndo = undefined;
    s.screen = "newissue";
  };

  const startEditIssue = (slug: string, repoRoot = l.repoRoot) => {
    const issueLayout = layout(repoRoot);
    const issue = findIssue(issueLayout, slug);
    if (!issue) { notify(`no issue ${slug}`); return; }
    const kind = (issue.kind === "ideas" || issue.kind === "features" || issue.kind === "bugs" ? issue.kind : "features") as "ideas" | "features" | "bugs";
    const priority = (issue.priority === "low" || issue.priority === "medium" || issue.priority === "high" ? issue.priority : "medium") as "low" | "medium" | "high";
    const verification = (kind === "ideas" ? "direct" : issue.verification === "verified" ? "verified" : "direct") as "direct" | "verified";
    s.newIssueRepo = repoRoot;
    s.newIssue = {
      kind,
      priority,
      acceptance: (issue.acceptance ?? []).join(", ") || defaultAcceptance(kind, verification),
      tags: (issue.tags ?? []).join(", "),
      depends: (issue.depends ?? []).join(", "),
      files: (issue.files ?? []).join(", "),
      keywords: (issue.keywords ?? []).join(", "),
      allow: (issue.allow ?? []).join(", "),
      post: (issue.post ?? []).join(", "),
      verification,
      review: issue.review === "human" ? "human" : "none",
      prompt: issue.prompt ?? "",
    };
    s.newIssueEdit = { slug: issue.slug, kind: issue.kind, status: issue.status };
    s.newIssueInsert = false;
    s.newIssueConfirm = false;
    s.newIssueCursor = 0;
    s.newIssueColon = false;
    s.newIssueFieldEdit = null;
    s.newIssueFieldUndo = undefined;
    s.selectedIssueSlug = issue.slug;
    s.selectedIssueRepo = repoRoot;
    s.screen = "newissue";
  };

  const forkRun = (detail: RunDetail) => {
    const summary = detail.summary;
    if (summary.status === "created" || summary.status === "running" || summary.status === "awaiting_input") {
      notify(`interrupt ${summary.id.slice(-8)} before forking; its worktree is still active`);
      return;
    }
    const repoLayout = layout(summary.repoRoot);
    const candidate = normalizeAgentName(summary.agent);
    const agent = AGENT_NAMES.includes(candidate) ? candidate : "architect";
    const machine = (() => {
      try { return loadMachineConfig(repoLayout); } catch { return undefined; }
    })();
    const defaults = resolveAgentConfig({
      role: agent,
      machineOverrides: machine?.agents[agent],
    });
    const configured = new Set(
      providerStatuses(createModelsCollection())
        .filter((status) => status.configured)
        .map((status) => status.id),
    );
    s.newRunRepo = summary.repoRoot;
    s.newrun = {
      ...forkSettingsFromRun({
        summary,
        events: detail.events,
        catalogue: loadCatalogue(repoLayout.catalogueFile),
        defaults,
        configuredProviders: configured,
      }),
    };
    // A legacy packet id is not an issue; do not attach a run to it.
    if (s.newrun.item && !findIssue(repoLayout, s.newrun.item)) {
      s.newrun.item = undefined;
    }
    // A finished run's issue is closed: the fork is new work, so let the
    // objective create a fresh issue instead of re-opening the old one.
    const detached = (summary.status === "completed" || summary.status === "cancelled") && Boolean(s.newrun.item);
    if (detached) s.newrun.item = undefined;
    // A generic inherited request ("Build the task.") hides the real objective.
    // When the run is attached to an issue, derive the request from it.
    const forkIssue = s.newrun.item ? findIssue(repoLayout, s.newrun.item) : null;
    if (forkIssue && (!s.newrun.prompt.trim() || isGenericTaskRequest(s.newrun.prompt))) {
      s.newrun.prompt = forkIssue.prompt || s.newrun.item || "";
    }
    resetNewRunUi();
    // Fork reproduces the parent's kept external mounts in the composer.
    for (const name of s.newrun.externals ?? []) {
      s.newRunContextIncluded.add(`external:${name}`);
    }
    s.newRunParentId = summary.id;
    s.screen = "newrun";
    notify(
      `forked settings from ${summary.id.slice(-8)}${detached ? " (finished issue detached)" : ""}; edit the request and start`,
    );
  };

  const resumeRun = (detail: RunDetail) => {
    const summary = detail.summary;
    if (summary.status === "completed" || summary.status === "cancelled") {
      notify(`run ${summary.id.slice(-8)} is already ${summary.status}; nothing to resume`);
      return;
    }
    if (summary.status === "running" && isPidAlive(summary.pid)) {
      notify(`run ${summary.id.slice(-8)} is still running; interrupt it first`);
      return;
    }
    // Detached like any other launch: cmdResume reopens the same record,
    // reuses the branch/worktree, and continues the transcript. A resume is
    // a new process, so it picks up the current build's caps and gates.
    if (launch(["resume", summary.id], summary.repoRoot)) {
      notify(`resuming ${summary.id.slice(-8)} (${summary.status})`);
    }
  };

  /** Re-run a blocked run's gates and retry the merge, with no model call.
   * The typical case: the worktree's merge was resolved by hand, and the work
   * only needs verifying and landing again. */
  const regatesRun = (detail: RunDetail) => {
    const summary = detail.summary;
    if (summary.status === "completed" || summary.status === "cancelled") {
      notify(`run ${summary.id.slice(-8)} is already ${summary.status}; nothing to re-gate`);
      return;
    }
    if (summary.status === "running" && isPidAlive(summary.pid)) {
      notify(`run ${summary.id.slice(-8)} is still running; interrupt it first`);
      return;
    }
    if (launch(["regates", summary.id], summary.repoRoot)) {
      notify(`re-running gates for ${summary.id.slice(-8)} (${summary.status})`);
    }
  };

  const cycleAgent = () => {
    const previousAgent = s.newrun.agent;
    const index = NEW_RUN_AGENTS.indexOf(previousAgent);
    s.newrun.agent = NEW_RUN_AGENTS[(index + 1) % NEW_RUN_AGENTS.length] ?? previousAgent;
    // A new agent means a new selection: clear the main issue and every
    // issue checkmark (primary and references) plus the select mode.
    s.newrun.item = undefined;
    for (const key of [...s.newRunContextIncluded]) {
      if (key.startsWith("issue:")) s.newRunContextIncluded.delete(key);
    }
    for (const key of [...s.newRunContextExcluded]) {
      if (key.startsWith("issue:")) s.newRunContextExcluded.delete(key);
    }
    s.newRunIssueMode = "primary";
    s.newRunSortMode = "default";
    notify(`agent ${s.newrun.agent}; issue selection cleared`);
  };

  const cycleAmbiguity = () => {
    const values = AMBIGUITY_MODES;
    s.newrun.ambiguity = values[(values.indexOf(s.newrun.ambiguity) + 1) % values.length]!;
  };

  const cycleMinFit = () => {
    // Start from the explicit override, or the agent's configured default when
    // none is set, so `f` adds 0.25 to what is showing instead of resetting.
    const current = s.newrun.minFit ?? agentDefFor(s.newRunRepo).minFit ?? MIN_FIT_MIN;
    const next = current + MIN_FIT_STEP;
    s.newrun.minFit = next > MIN_FIT_MAX ? MIN_FIT_MIN : next;
  };

  const cycleFloors = () => {
    const floors: NewRunState["floors"][] = ["role", "strict", "off"];
    s.newrun.floors = floors[(floors.indexOf(s.newrun.floors) + 1) % floors.length]!;
  };

  const cycleTier = () => {
    const tiers: NewRunState["tier"][] = ["paid", "free", "local"];
    s.newrun.tier = tiers[(tiers.indexOf(s.newrun.tier) + 1) % tiers.length]!;
    // The fallback can never equal the primary tier.
    if (s.newrun.tier2 === s.newrun.tier) s.newrun.tier2 = "none";
    // minFit is untouched: undefined keeps following the agent's configured
    // floor, an explicit `f` value stays exactly as set.
  };

  const cycleTier2 = () => {
    // Fallback tier: none disables it; it can never equal the primary tier.
    const tiers = (["paid", "free", "local", "none"] as const).filter((tier) => tier !== s.newrun.tier);
    s.newrun.tier2 = tiers[(tiers.indexOf(s.newrun.tier2) + 1) % tiers.length]!;
  };

  const agentDefFor = (repoRoot = l.repoRoot): any => {
    return agentDef(layout(repoRoot), s.newrun.agent);
  };

  /**
   * Apply minFit and floors overrides to a copy of the agent def, so the
   * preview, picker, and CLI-args builder all use the same effective thresholds.
   */
  const effectiveDefForRun = (def: any) => {
    const effective = { ...def, minAxes: { ...(def.minAxes ?? {}) } };
    if (s.newrun.minFit !== undefined) effective.minFit = s.newrun.minFit ?? 0;
    if (s.newrun.floors === "off") {
      effective.minFit = 0;
      for (const axis of CAPABILITY_AXES) effective.minAxes[axis] = 0;
    }
    if (s.newrun.floors === "strict") {
      for (const axis of CAPABILITY_AXES) {
        const current = effective.minAxes[axis] ?? def.minFit;
        effective.minAxes[axis] = Math.min(10, Math.round((current + 0.5) * 10) / 10);
      }
    }
    return effective;
  };

  // Hint scoring walks the whole cached map (70-130ms on a 37k-file repo).
  // Refresh only on real events: opening the composer, changing the issue, or
  // finishing prompt edit. No timer and no per-keystroke work — the runner
  // recomputes hints from the final prompt at run creation regardless.
  let runHintCache: { key: string; hints: FileHint[] } | null = null;
  let hintWasInsert = false;
  let hintWasComposer = false;

  const modelPreview = (): {
    context: ContextPreview;
    model?: CatalogueRow;
    fit?: number;
    estimate?: { inputTokens: number; outputTokens: number };
    error?: string;
    machine?: MachineConfig;
    fileHints: FileHint[];
  } => {
    const newRunLayout = layout(s.newRunRepo);
    const newRunIssue = s.newrun.item ? findIssue(newRunLayout, s.newrun.item) : null;

    const hintKey = `${s.newRunRepo}\0${s.newrun.item ?? ""}`;
    const inComposer = s.screen === "newrun";
    const refreshHints =
      !runHintCache ||
      runHintCache.key !== hintKey ||
      (inComposer && !hintWasComposer) ||
      (hintWasInsert && !s.newRunInsert);
    hintWasInsert = inComposer && s.newRunInsert;
    hintWasComposer = inComposer;
    let fileHints: FileHint[];
    if (refreshHints) {
      const cachedMap = readCachedMap(newRunLayout.repoRoot);
      const request = s.newrun.prompt.trim() || newRunIssue?.prompt || "";
      fileHints = cachedMap
        ? suggestHints({ map: cachedMap, request, repoRoot: newRunLayout.repoRoot, limit: 3 })
        : [];
      runHintCache = { key: hintKey, hints: fileHints };
    } else {
      fileHints = runHintCache!.hints;
    }

    // Everything below depends on the repo/issue, not on the text being typed.
    // Cache it for the duration of an insert session so keystrokes stay cheap.
    const skillModesKey = [...s.newRunSkillModes.entries()].sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, v]) => `${k}=${v}`).join(",");
    const includedFilesKey = [...s.newRunContextIncluded].filter((key) => key.startsWith("file:")).sort().join(",");
    const includedIssuesKey = [...s.newRunContextIncluded].filter((key) => key.startsWith("issue:")).sort().join(",");
    const includedRefsKey = [...s.newRunContextIncluded].filter((key) => key.startsWith("reference:")).sort().join(",");
    const includedExternalsKey = [...s.newRunContextIncluded].filter((key) => key.startsWith("external:")).sort().join(",");
    const previewKey = `${s.newRunRepo}\0${s.newrun.item ?? ""}\0${s.newrun.agent}\0${skillModesKey}\0${includedFilesKey}\0${includedIssuesKey}\0${includedRefsKey}\0${includedExternalsKey}`;
    const previewTtl = s.newRunInsert ? 60_000 : 5_000;
    if (
      !s.newRunPreviewCache ||
      s.newRunPreviewCache.key !== previewKey ||
      Date.now() - s.newRunPreviewCache.at > previewTtl
    ) {
      const statuses = providerStatuses(createModelsCollection());
      const machine = (() => { try { return loadMachineConfig(newRunLayout); } catch { return undefined; } })();
      s.newRunPreviewCache = {
        key: previewKey,
        at: Date.now(),
        context: previewContext(newRunLayout, "", {
          agent: s.newrun.agent,
          docsIndex: machine?.context.docsIndex,
          files: [...s.newRunContextIncluded]
            .filter((key) => key.startsWith("file:"))
            .map((key) => key.slice("file:".length)),
          issues: [...s.newRunContextIncluded]
            .filter((key) => key.startsWith("issue:"))
            .map((key) => key.slice("issue:".length)),
          docs: [...s.newRunContextIncluded]
            .filter((key) => key.startsWith("docs:"))
            .map((key) => key.slice("docs:".length)),
          references: [...s.newRunContextIncluded]
            .filter((key) => key.startsWith("reference:"))
            .map((key) => key.slice("reference:".length)),
          externals: [...s.newRunContextIncluded]
            .filter((key) => key.startsWith("external:"))
            .map((key) => key.slice("external:".length)),
          defaultSkills: defaultSkillsFor({
            agent: s.newrun.agent,
            verification: newRunIssue?.verification ?? "direct",
          }),
          skillPresets: roleSkillPresets(s.newrun.agent),
          skillOverrides: Object.fromEntries(s.newRunSkillModes),
        }),
        machine,
        catalogue: loadCatalogue(newRunLayout.catalogueFile),
        configured: new Set(statuses.filter((status) => status.configured).map((status) => status.id)),
        availability: loadAvailability(l.home),
      };
    }
    const base = s.newRunPreviewCache;
    const previewIssue = newRunIssue;
    const previewPrompt =
      s.newrun.prompt.trim() ||
      (previewIssue ? previewIssue.prompt : "");
    const context: ContextPreview = { ...base.context, promptChars: previewPrompt.length };
    const machine = base.machine;
    const catalogue = base.catalogue;
    if (!machine || !catalogue) return { context, error: "configuration/catalogue unavailable", machine, fileHints: fileHints };
    let resolved;
    try {
      resolved = resolveAgent(newRunLayout, s.newrun.agent, {
        machineOverrides: machine.agents[s.newrun.agent],
        runOverrides: {
          approval: s.newrun.approval,
          ambiguity: s.newrun.ambiguity,
        },
        verification: newRunIssue?.verification ?? "direct",
      });
    } catch {
      return { context, error: `unknown agent ${s.newrun.agent}`, machine, fileHints: fileHints };
    }
    const ap = resolved.def;
    if (!ap) return { context, error: `unknown agent ${s.newrun.agent}`, machine, fileHints: fileHints };
    s.newRunRequiredSkills = [...resolved.def.requiredSkills];
    const toolChars = toolSchemaChars(resolved.def.tools);
    // One selection context for preview: same builder the run uses, so the
    // picker shows exactly what the run will enforce (floors, tier, pin).
    // No runtime filter here — the preview must not veto rows the refreshed
    // run collection may still instantiate; the run enforces staleness.
    const select = (requireModel?: string, tier?: NewRunState["tier2"]) => {
      const ctx = resolveSelectionContext({
        role: s.newrun.agent,
        layout: newRunLayout,
        machine,
        def: effectiveDefForRun(agentDefFor(s.newRunRepo)),
        tier: tier && tier !== "none" ? tier : s.newrun.tier,
        ...(requireModel ? { pin: { model: requireModel } } : {}),
      });
      return pickWithContext(ctx, {
        agent: s.newrun.agent,
        machine,
        catalogue: catalogue.models,
        configuredProviders: base.configured,
        availability: base.availability,
        fundedProviders: fundedProviderIds(machine.providers),
        contextChars: context.chars + context.promptChars + toolChars,
      });
    };
    let result = select(s.newrun.model);
    if ("error" in result && s.newrun.model) {
      // A fork or an earlier pick can leave a pin that is now unavailable,
      // unfunded, or below this agent's floors. Prefer auto-selection over a
      // dead end, and say what happened.
      const pinned = s.newrun.model;
      const fallback = select(undefined);
      if (!("error" in fallback)) {
        s.newrun.model = undefined;
        notify(`pinned model ${pinned} is not eligible; using auto-selection`);
        result = fallback;
      }
    }
    if ("error" in result && s.newrun.tier2 !== "none" && s.newrun.tier2 !== s.newrun.tier) {
    const tier2pick = select(s.newrun.model, s.newrun.tier2);
    if (!("error" in tier2pick)) {
      result = tier2pick;
    }
  }
  if ("error" in result) {
      const reasons = Object.entries(result.rejectedByReason)
        .sort((a, b) => b[1] - a[1])
        .slice(0, 3)
        .map(([reason, count]) => `${modelReasonLabel(reason)} ${count}`)
        .join(", ");
      const pin = s.newrun.model ? ` · pinned ${s.newrun.model}` : "";
      return {
        context,
        error: reasons ? `${result.error} (${reasons})${pin}` : `${result.error}${pin}`,
        machine,
        fileHints: fileHints,
      };
    }
    return {
      context,
      model: result.selected,
      fit: result.candidates.find((candidate) => candidate.key === result.selected.key)?.fit,
      estimate: result.estimate,
      machine,
      fileHints: fileHints,
    };
  };

  const buildNewRunArgs = (): string[] | null => {
    if (s.newrun.prompt.trim().length === 0 && !s.newrun.item) {
      notify("type a task before starting");
      return null;
    }
    // Validate git + remote before spawning.
    const buildRepoRoot = layout(s.newRunRepo).repoRoot;
    const gitVersion = spawnSync("git", ["--version"], { cwd: buildRepoRoot });
    if (gitVersion.error || gitVersion.status !== 0) {
      notify("git is required; install git and try again");
      return null;
    }
    const gitRemote = spawnSync("git", ["remote", "-v"], { cwd: buildRepoRoot });
    if (gitRemote.error || gitRemote.status !== 0 || !gitRemote.stdout.toString().trim()) {
      notify("no git remote; configure one with `git remote add origin <url>`");
      return null;
    }
    const modelState = modelPreview();
    if (modelState.error) {
      notify(`no model is ready: ${modelState.error}`);
      return null;
    }
    const previewPolicy: any = agentDefFor(s.newRunRepo);
    const args = [
      "run",
      "--agent", s.newrun.agent,
      ...(s.newrun.model ? ["--model", s.newrun.model] : []),
      "--tier", s.newrun.tier,
      ...(s.newrun.tier2 !== "none" && s.newrun.tier2 !== s.newrun.tier ? ["--tier2", s.newrun.tier2] : []),
      "--approval", s.newrun.approval,
      "--ambiguity", s.newrun.ambiguity,
      ...(s.newRunParentId ? ["--parent", s.newRunParentId] : []),
    ];
    if (modelState.model && previewPolicy) {
      const budget = contextBudget(
        modelState.model.context,
        previewPolicy.expectedOutputTokens,
      );
      args.push("--context-budget", String(budget.inputChars));
    }
    if (s.newrun.floors === "off") {
      args.push("--min-fit", "0");
    } else if (s.newrun.minFit !== undefined) {
      args.push("--min-fit", String(s.newrun.minFit ?? 0));
    }
    if (s.newrun.floors === "off") {
      args.push("--min-axes", "reasoning=0,code=0,agentic=0,general=0");
    } else if (s.newrun.floors === "strict") {
      const ap: any = previewPolicy;
      const floors = CAPABILITY_AXES.map((axis) => {
        const current = ap?.minAxes?.[axis] ?? ap?.minFit ?? 6;
        return `${axis}=${Math.min(10, Math.round((current + 0.5) * 10) / 10)}`;
      });
      args.push("--min-axes", floors.join(","));
    }
    if (s.newRunScriptAllow.size > 0) {
      // Per-run only: recorded with the run, never written to config.
      args.push("--allow-script", [...s.newRunScriptAllow].join(","));
    }
    if (s.newrun.item) {
      args.push("--item", s.newrun.item);
    }
    if (s.newrun.kind) {
      args.push("--kind", s.newrun.kind);
    }
    if (s.newrun.priority) {
      args.push("--priority", s.newrun.priority);
    }
    if (s.newrun.tags && s.newrun.tags.length > 0) {
      args.push("--tags", JSON.stringify(s.newrun.tags));
    }
    const excludedSections = [...s.newRunContextExcluded]
      .filter((key) => key.startsWith("section:"))
      .map((key) => key.slice("section:".length));
    const excludedItems = [...s.newRunContextExcluded].filter((key) => !key.startsWith("section:"));
    if (excludedSections.length > 0 || excludedItems.length > 0) {
      args.push("--context-exclude", JSON.stringify({ sections: excludedSections, items: excludedItems }));
    }
    const includedFiles = [...s.newRunContextIncluded]
      .filter((key) => key.startsWith("file:"))
      .map((key) => key.slice("file:".length));
    const includedIssues = [...s.newRunContextIncluded]
      .filter((key) => key.startsWith("issue:"))
      .map((key) => key.slice("issue:".length));
    const includedDocs = [...s.newRunContextIncluded]
      .filter((key) => key.startsWith("docs:"))
      .map((key) => key.slice("docs:".length));
    const includedReferences = [...s.newRunContextIncluded]
      .filter((key) => key.startsWith("reference:"))
      .map((key) => key.slice("reference:".length));
    const includedExternals = [...s.newRunContextIncluded]
      .filter((key) => key.startsWith("external:"))
      .map((key) => key.slice("external:".length));
    if (includedFiles.length > 0 || includedIssues.length > 0 || includedDocs.length > 0 || includedReferences.length > 0 || includedExternals.length > 0) {
      args.push("--context-include", JSON.stringify({
        ...(includedFiles.length > 0 ? { files: includedFiles } : {}),
        ...(includedIssues.length > 0 ? { issues: includedIssues } : {}),
        ...(includedDocs.length > 0 ? { docs: includedDocs } : {}),
        ...(includedReferences.length > 0 ? { references: includedReferences } : {}),
        ...(includedExternals.length > 0 ? { externals: includedExternals } : {}),
      }));
    }
    if (s.newRunSkillModes.size > 0) {
      args.push("--skill-modes", JSON.stringify(Object.fromEntries(s.newRunSkillModes)));
    }
    if (s.newrun.prompt.trim().length > 0) args.push(s.newrun.prompt);
    return args;
  };

  const submitNewRun = () => {
    s.newRunColon = false;
    const args = buildNewRunArgs();
    if (!args) return;
    if (launch(args, s.newRunRepo)) {
      // Allow-once is per run: clear it so the next composer starts from the
      // configuration's Trust list, not this run's temporary grants.
      s.newRunScriptAllow.clear();
      notify("run started; opening it when the record appears");
      s.screen = "run";
      s.page = "runs";
      s.selectedRunId = null;
      // The 1s background tick is too coarse for run handoff. Repaint fast
      // until the record resolves so the run-details s.screen opens promptly.
      if (s.pendingFastTimer) clearInterval(s.pendingFastTimer);
      s.pendingFastTimer = setInterval(() => {
        if (s.pendingRunAt === 0 || s.pendingRunWarned) {
          if (s.pendingFastTimer) clearInterval(s.pendingFastTimer);
          s.pendingFastTimer = null;
          return;
        }
        draw();
      }, 250);
    }
  };

  const submitNewIssue = () => {
    s.newIssueColon = false;
    const prompt = s.newIssue.prompt.trim();
    if (!prompt) {
      notify(s.newIssueEdit ? "type an issue body before updating" : "type an issue body before creating");
      return;
    }
    const issueLayout = layout(s.newIssueRepo);
    const parseCsv = (text: string): string[] =>
      text.split(",").map((s) => s.trim()).filter((s) => s.length > 0);
    const acceptance = parseCsv(s.newIssue.acceptance);
    const tags = parseCsv(s.newIssue.tags);
    const depends = parseCsv(s.newIssue.depends);
    const files = parseCsv(s.newIssue.files);
    const keywords = parseCsv(s.newIssue.keywords);
    const allow = parseCsv(s.newIssue.allow);
    const post = parseCsv(s.newIssue.post);
    const editTarget = s.newIssueEdit;
    if (editTarget) {
      try {
        const updated = updateIssueContents(issueLayout, editTarget.slug, {
          prompt,
          priority: s.newIssue.priority,
          tags,
          depends,
          files,
          acceptance,
          keywords,
          allow,
          post,
          verification: s.newIssue.verification,
          review: s.newIssue.review,
        });
        if (!updated) { notify(`no issue ${editTarget.slug}`); return; }
        const slug = editTarget.slug;
        s.newIssueEdit = null;
        s.selectedIssueSlug = slug;
        s.selectedIssueRepo = s.newIssueRepo;
        s.screen = "issue";
        s.page = "runs";
        notify(`issue ${slug} updated`);
        draw();
      } catch (error) {
        notify(`failed to update issue: ${error instanceof Error ? error.message : String(error)}`);
      }
      return;
    }
    // Slug from first line of prompt, lowercased and hyphenated.
    const firstLine = prompt.split("\n")[0]!.trim();
    const slug = firstLine
      .replace(/[^a-z0-9-]+/gi, "-")
      .replace(/^-+|-+$/g, "")
      .toLowerCase()
      .slice(0, 60) || "untitled";

    try {
      writeIssue(issueLayout, {
        kind: s.newIssue.kind,
        slug,
        prompt,
        priority: s.newIssue.priority,
        ...(tags.length > 0 ? { tags } : {}),
        ...(depends.length > 0 ? { depends } : {}),
        ...(files.length > 0 ? { files } : {}),
        ...(acceptance.length > 0 ? { acceptance } : {}),
        ...(keywords.length > 0 ? { keywords } : {}),
        ...(allow.length > 0 ? { allow } : {}),
        ...(post.length > 0 ? { post } : {}),
        verification: s.newIssue.verification,
        ...(s.newIssue.review === "human" ? { review: "human" as const } : {}),
      });
      // writeIssue commits the file into the nested repo.
      s.screen = "list";
      notify(`issue ${slug} created`);
      draw();
    } catch (error) {
      notify(`failed to create issue: ${error instanceof Error ? error.message : String(error)}`);
    }
  };

  const pendingForRun = (run: RunSummary | undefined) => {
    if (!run) return null;
    const detail = findRunDetail(run.id);
    if (!detail) return null;
    const pending = pendingQuestions(
      detail.events.filter((event) => event.type === "question") as Array<{
        questionId?: string;
        text?: string;
        options?: string[];
        askId?: string;
        header?: string;
        why?: string;
        plan?: string;
        index?: number;
      }>,
      readInbox(detail.dir),
    );
    return pending.length > 0 ? pending : null;
  };

  const answerRun = (run: RunRow | RunSummary | undefined) => {
    const summary = "run" in (run ?? {}) ? (run as RunRow & { run: RunSummary }).run : (run as RunSummary | undefined);
    if (!summary) return;
    const detail = findRunDetail(summary.id);
    if (!detail) { notify("run record not found"); return; }
    const pending = pendingForRun(summary);
    if (!pending || pending.length === 0) { notify("no pending question"); return; }
    s.selectedRunId = detail.summary.id;
    s.answerQuestions = pending.map((q, index) => ({
      questionId: q.questionId!,
      header: q.header ?? `Question ${index + 1}`,
      text: q.text ?? "",
      options: q.options ?? [],
      ...(q.why ? { why: q.why } : {}),
    }));
    s.answerTexts = pending.map(() => "");
    s.answerIndex = 0;
    s.answerQuestionId = pending[0]!.questionId!;
    s.answerOptions = pending[0]!.options ?? [];
    s.answerText = "";
    s.answerPlan = pending[0]!.plan ?? "";
    s.answerInsert = false;
    s.answerColon = false;
    s.answerScroll = 0;
    s.screen = "answer";
  };

  const interrupt = (summary: RunSummary | undefined) => {
    if (!summary) return;
    const active = ["created", "running", "awaiting_input", "paused", "interrupted"];
    if (!active.includes(summary.status)) { notify(`run is ${summary.status}; nothing to stop`); return; }
    const action = summary.status === "running" ? "interrupt" : "cancel";
    const dir = join(summary.repoRoot, ".machine_code", "local", "runs", summary.id);
    let seq = 1;
    try {
      const ack = JSON.parse(readFileSync(join(dir, "control.ack"), "utf8")) as { seq?: number };
      if (typeof ack.seq === "number") seq = ack.seq + 1;
    } catch { /* no ack */ }
    try {
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "control"), JSON.stringify({ seq, action, from: process.pid }) + "\n", "utf8");
      notify(action === "cancel" ? "cancel requested" : "interrupt requested");
    } catch { notify("could not write control request"); }
  };

  const startPrompt = (summary: RunSummary | undefined) => {
    if (!summary) return;
    s.selectedRunId = summary.id;
    s.promptText = "";
    s.screen = "prompt";
  };

  const submitPrompt = () => {
    const detail = runDetailData();
    if (!detail || s.promptText.trim().length === 0) { notify("type a prompt"); return; }
    const prompt = s.promptText;
    if (detail.summary.status === "running") {
      // Live run: deliver via the control file so the running process picks it up.
      sendControl(detail.summary.repoRoot, detail.summary.id, "prompt", { prompt });
      notify("prompt injected into running run");
    } else if (detail.summary.status === "completed" || detail.summary.status === "cancelled") {
      // A finalized run cannot resume, so a transcript injection would never
      // fire. Carry the typed change into a fork instead: same context, new run.
      forkRun(detail);
      s.newrun.prompt = prompt;
      s.promptText = "";
      notify(`run is ${detail.summary.status}; forked its context with your change — press :! to start`);
      return;
    } else {
      // Interrupted/paused: append to the transcript; fires as the next resume turn.
      if (injectPrompt(detail.dir, prompt)) notify("prompt queued for the next resume");
      else notify("run has no transcript to inject into");
    }
    s.screen = "run";
  };

  const runDetailData = (): RunDetail | null => (s.selectedRunId ? findRunDetail(s.selectedRunId) : null);

  const changeDiffs = new Map<string, string>();
  const currentChanges = (detail: RunDetail): ChangeSummary => {
    let data: ChangeSummary;
    if (s.changesCache && s.changesCache.runId === detail.summary.id && Date.now() - s.changesCache.at < 4_000) {
      data = s.changesCache.data;
    } else {
      data = changesFor(detail.summary.worktree, detail.summary);
      s.changesCache = { runId: detail.summary.id, at: Date.now(), data };
      changeDiffs.clear();
    }
    // File bodies load only for the opened file: one git call, not one per
    // changed file (a big worktree would freeze the UI for seconds).
    const open = s.changeOpen;
    if (s.runSection === "changes" && open !== null && open >= 0 && open < data.files.length) {
      const file = data.files[open]!;
      if (!file.diff) {
        const key = `${detail.summary.id}:${file.path}`;
        if (!changeDiffs.has(key)) changeDiffs.set(key, changeFileDiff(detail.summary, file));
        file.diff = changeDiffs.get(key) ?? "";
      }
    }
    return data;
  };

  const searchSeed = (): string => {
    if (s.page === "runs") return s.runsText;
    if (s.page === "models") return s.modelText;
    return s.searchText;
  };

  const applySearch = () => {
    if (s.page === "runs") s.runsText = s.searchText;
    else if (s.page === "models") s.modelText = s.searchText;
    s.searchMode = false;
  };

  /* --------------------------------------------------------------- render */

  const draw = () => {
    const cols = Math.max(20, process.stdout.columns || 120);
    const rows = Math.max(6, process.stdout.rows || 40);
    const narrow = cols < 84;
    /** Run rows need the wider one-line layout; below this they stack identity and request. */
    const runNarrow = cols < 120;
    const short = rows < 24;
    const footerReserve = cols < 50 ? 7 : cols < 70 ? 6 : cols < 90 ? 5 : cols < 110 ? 4 : 3;
    // The composer and models pages never need the run list; skipping the
    // filesystem walk there keeps prompt typing responsive.
    const needRunData =
      s.pendingRunAt > 0 ||
      (s.page === "runs" && (s.screen === "list" || s.screen === "run" || s.screen === "issue"));
    const allRuns = needRunData ? listAllRuns(l.home).filter((run) => !s.deletingRuns.has(run.id)) : [];
    const counts = needRunData ? headerCounts(allRuns) : headerCounts([]);
    const settingsMachine = (() => { try { return loadMachineConfig(l); } catch { return undefined; } })();
    const theme = resolveTheme(settingsMachine?.theme);
    if (s.toast && Date.now() - s.toastAt > 8_000) s.toast = "";

    // Resolve a newly launched run before the header is built, so the first
    // frame already shows the run-detail chrome. The watch never silently
    // gives up while the placeholder is on screen: slow first starts
    // (worktree, fetch, catalogue) can take minutes, and dropping the watch
    // is what stranded users on "awaiting record" forever.
    if (s.pendingRunAt > 0) {
      const fresh = allRuns
        .filter((run) => new Date(run.startedAt).getTime() >= s.pendingRunAt - 1_500)
        .sort((a, b) => (a.startedAt < b.startedAt ? 1 : -1))[0];
      if (fresh) {
        s.selectedRunId = fresh.id;
        s.runSection = "overview";
        s.screen = "run";
        s.page = "runs";
        s.pendingRunAt = 0;
        s.pendingRunStderr = "";
        s.pendingRunWarned = false;
        notify(`opened new run ${fresh.id.slice(-8)}`);
      } else if (s.screen !== "run" || s.selectedRunId !== null) {
        // User navigated away from the placeholder; stop watching quietly.
        // The next launch re-arms the watch.
        s.pendingRunAt = 0;
      } else if (Date.now() - s.pendingRunAt > 30_000 && !s.pendingRunWarned) {
        s.pendingRunWarned = true;
        if (s.pendingFastTimer) {
          clearInterval(s.pendingFastTimer);
          s.pendingFastTimer = null;
        }
        notify("still no run record after 30s — first starts can take minutes (worktree, fetch, catalogue); staying here keeps watching");
      }
    }

    const runsListScreen = s.page === "runs" && s.screen === "list";
    const runIndicators = [
      `${G}●${R} ${counts.active} running`,
      `${Y}!${R} ${counts.awaiting} awaiting`,
    ];
    const statusTokens: string[] = [];

    let catalogue: CatalogueDocument | null = null;
    let statuses: ReturnType<typeof providerStatuses> = [];
    if (s.page === "models") {
      try {
        const mtime = statSync(l.catalogueFile).mtimeMs;
        if (!s.catalogueCache || s.catalogueCache.mtime !== mtime) {
          s.catalogueCache = { mtime, doc: loadCatalogue(l.catalogueFile) };
        }
        catalogue = s.catalogueCache.doc;
      } catch {
        catalogue = loadCatalogue(l.catalogueFile);
      }
      if (!s.statusesCache || Date.now() - s.statusesCache.at > 5_000) {
        s.statusesCache = { at: Date.now(), statuses: providerStatuses(createModelsCollection()) };
      }
      statuses = s.statusesCache.statuses;
    }
    const activeProviders = new Set(statuses.map((status) => status.id));
    // Hide stale rows for providers that are disabled or no longer registered.
    const catalogueRows = (catalogue?.models ?? []).filter((row) => activeProviders.has(row.providerID));
    const configured = new Set(statuses.filter((status) => status.configured).map((status) => status.id));
    const modelRows = s.page === "models"
      ? filterModels(catalogueRows, {
          text: s.modelText,
          providers: s.modelsAll ? undefined : configured,
          codingOnly: s.modelsCoding,
          sort: s.modelSort,
          weights: policyWeightsFor(s.newrun.agent),
        })
      : [];
    if (s.modelSel >= modelRows.length) s.modelSel = Math.max(0, modelRows.length - 1);
    const selectedModel = modelRows[s.modelSel];

    const settingsRows = s.page === "settings" ? buildSettings(l, settingsMachine) : [];
    if (s.settingsSel >= settingsRows.length) s.settingsSel = Math.max(0, settingsRows.length - 1);

    const chrome = renderHeader({
      cols, theme, page: s.page, screen: s.screen, toast: s.toast,
      runIndicators,
      statusTokens,
      modelCount: modelRows.length,
      modelFilter: s.modelText,
      newRunRepo: s.newRunRepo,
      orchestrateRepo: s.orchestrateRepo ?? l.repoRoot,
      runsList: runsListScreen,
    });
    const header = chrome.header;
    const headerTone = chrome.headerTone;
    const backHeader = chrome.backHeader;
    const runDetailHeader = chrome.runDetailHeader;
    // Prompt editing moves its controls into the body but keeps the model line.
    const hideFooter = s.screen === "newrun" && s.newRunInsert;
    const bodyH = Math.max(1, rows - header.length - footerReserve);

    const scopedRuns = s.runsRepoScope === "cwd" ? allRuns.filter((run) => run.repoRoot === l.repoRoot) : allRuns;
    const filteredRuns = runsListScreen ? scopedRuns : [];
    const workGroup = s.runsGroup === "all" || s.runsGroup === "category" || s.runsGroup === "deps";
    const issuesByRepo: Record<string, readonly Issue[]> = {};
    // Repo rows of orchestrated repos carry the Orchestrating… badge; the
    // store flag is the source of truth, re-read every frame like the issues.
    const orchestratingRepos = new Set<string>();
    for (const root of new Set([l.repoRoot, ...filteredRuns.map((run) => run.repoRoot)])) {
      issuesByRepo[root] = listIssues(layout(root));
      if (readOrchestratorState(layout(root)).active) orchestratingRepos.add(root);
    }
    const runIndex = buildRunIndex({
      runs: filteredRuns,
      group: s.runsGroup,
      collapsed: s.collapsed,
      text: s.runsText,
      attentionOnly: s.runsAttention,
      preferredRepo: l.repoRoot,
      ...(workGroup ? { issueRepo: l.repoRoot, issuesByRepo } : {}),
      orchestratingRepos,
    });
    if (s.runsSel >= runIndex.selectable.length) s.runsSel = Math.max(0, runIndex.selectable.length - 1);
    const selectedRow = runIndex.selectable[s.runsSel];
    const focus = focusRowIds(runIndex.rows, selectedRow);

    let body: string[] = [];
    let actions = "";
    /** A second footer command row for view controls that would otherwise crowd the main one. */
    let extraActions = "";
    let secondary = "";
    /** New-run content pinned to the bottom of the body, directly above the footer. */
    let bottomAlign: { above: string[]; block: string[]; filler?: string } | null = null;
    /** True when `secondary` already carries its own styling (new-run model info). */
    let secondaryStyled = false;
    /** Run details show only the working directory in their footer. */
    let runCwd = "";
    let runHints = "";
    /** Right-aligned MAP/SEM/LSP status for the bottom footer. */
    let footerMapTokens: string[] = [];
    /** Context usage shown at the far left of the index footer row. */
    let footerCtx = "";
    /** Override for the bottom footer band; new-run uses the body surface. */
    let footerBandTone = "";

    /* ------------------------------------------------------------- runs */
    if (s.page === "runs" && s.screen === "list") {
      const frame = renderRunsList({
        cols, narrow, runNarrow, bodyH, theme, toast: s.toast,
        index: runIndex,
        selectedRow,
        focus,
        group: s.runsGroup,
        reposScope: s.runsRepoScope,
        pendingFor: pendingForRun,
        scroll: s.runsScroll,
      });
      s.runsScroll = frame.scroll;
      body = frame.body;
      actions = frame.actions;
      extraActions = frame.extraActions;
      secondary = frame.secondary;
    }

    /* ----------------------------------------------------------- delete */
    else if (s.screen === "delete") {
      const frame = renderDeleteConfirm(s.deleteTarget, bodyH);
      if (!frame) {
        s.screen = s.deleteReturn;
        return draw();
      }
      body = frame.body;
      actions = frame.actions;
      secondary = frame.secondary;
    }

    /* ---------------------------------------------------------- new run */
    else if (s.screen === "newrun") {
      const frame = renderComposer({
        cols, narrow, bodyH, theme, toast: s.toast,
        run: s.newrun,
        repoRoot: s.newRunRepo,
        home: l.home,
        insert: s.newRunInsert,
        confirm: s.newRunConfirm,
        cursor: s.newRunCursor,
        colon: s.newRunColon,
        contextTab: s.newRunContextTab,
        contextItem: s.newRunContextItem,
        contextItemKey: s.newRunContextItemKey,
        contextFilter: s.newRunContextFilter,
        contextFiltering: s.newRunContextFiltering,
        excluded: s.newRunContextExcluded,
        included: s.newRunContextIncluded,
        scriptAllow: s.newRunScriptAllow,
        sortMode: s.newRunSortMode,
        issueMode: s.newRunIssueMode,
        skillModes: s.newRunSkillModes,
        skillShown: s.newRunSkillShown,
        preview: modelPreview(),
        pickers: {
          model: s.modelPick === null ? null : {
            entries: s.modelPickEntries,
            sel: s.modelPickSel,
            text: s.modelPickText,
            sort: s.modelPickSort,
          },
          issue: s.itemPick === null ? null : {
            text: s.itemPickText,
            sel: s.itemPickSel,
            list: pickerIssues(),
          },
        },
        agentIsolates,
        mapTokens: mapStatusTokens,
      });
      body = frame.body;
      actions = frame.actions;
      secondary = frame.secondary;
      secondaryStyled = frame.secondaryStyled;
      bottomAlign = frame.bottomAlign;
      footerMapTokens = frame.footerMapTokens;
      footerBandTone = frame.footerBandTone;
      footerCtx = frame.footerCtx;
      s.newRunContextTab = frame.contextTab;
      s.newRunContextSectionKey = frame.contextSectionKey;
      s.newRunContextItemKeys = frame.contextItemKeys;
      s.newRunContextItemAvailable = frame.contextItemAvailable;
      s.newRunContextItem = frame.contextItem;
      s.newRunContextItemKey = frame.contextItemKey;
      s.modelPickSel = frame.modelPickSel;
      s.itemPickSel = frame.itemPickSel;
    }

    /* ------------------------------------------------------- new issue */
    else if (s.screen === "newissue") {
      const frame = renderIssueComposer({
        cols, narrow, bodyH, theme, toast: s.toast,
        settings: s.newIssue,
        repoRoot: s.newIssueRepo,
        insert: s.newIssueInsert,
        cursor: s.newIssueCursor,
        colon: s.newIssueColon,
        confirm: s.newIssueConfirm,
        fieldEdit: s.newIssueFieldEdit,
        fieldCursor: s.newIssueFieldCursor,
        editing: !!s.newIssueEdit,
      });
      body = frame.body;
      actions = frame.actions;
      secondary = frame.secondary;
      bottomAlign = frame.bottomAlign;
    }

    /* ------------------------------------------------------------ model */
    else if (s.page === "models" && s.screen === "model" && s.selectedModelKey) {
      const frame = renderModelDetail({
        cols, narrow, bodyH, theme, toast: s.toast,
        home: l.home,
        row: catalogueRows.find((row) => row.key === s.selectedModelKey),
        rows: catalogueRows,
        agent: s.newrun.agent,
        weights: policyWeightsFor(s.newrun.agent),
        probing: s.probingModels.has(s.selectedModelKey),
        scroll: s.modelScroll,
      });
      if (!frame) {
        s.screen = "list";
        return draw();
      }
      s.modelScroll = frame.scroll;
      body = frame.body;
      actions = frame.actions;
      secondary = frame.secondary;
    }

    /* ----------------------------------------------------------- models */
    else if (s.page === "models" && s.screen === "list") {
      const frame = renderModelsList({
        cols, narrow, bodyH, theme, toast: s.toast,
        home: l.home,
        repoRoot: l.repoRoot,
        rows: modelRows,
        group: s.modelGroup,
        collapsed: s.modelCollapsed,
        selected: s.modelSel,
        scroll: s.modelScroll,
        filterText: s.modelText,
        showAllProviders: s.modelsAll,
        codingOnly: s.modelsCoding,
        sort: s.modelSort,
        probing: s.probingModels,
      });
      s.modelDisplay = frame.display;
      s.modelSel = frame.selected;
      s.modelScroll = frame.scroll;
      body = frame.body;
      actions = frame.actions;
      secondary = frame.secondary;
    }

    /* ------------------------------------------------------------ spend */
    else if (s.page === "spend") {
      const frame = renderSpend({
        cols, narrow, bodyH, theme, toast: s.toast,
        home: l.home,
        hoursWindow: s.spendHoursWindow,
        groupBy: s.spendBy,
        scroll: s.spendScroll,
      });
      s.spendScroll = frame.scroll;
      body = frame.body;
      actions = frame.actions;
      secondary = frame.secondary;
    }

    /* --------------------------------------------------------- settings */
    else if (s.page === "settings") {
      const frame = renderSettings({
        cols, narrow, bodyH, theme, toast: s.toast,
        layout: l,
        rows: settingsRows,
        selectedIndex: s.settingsSel,
        scroll: s.settingsScroll,
      });
      s.settingsScroll = frame.scroll;
      body = frame.body;
      actions = frame.actions;
      secondary = frame.secondary;
    }

    /* ----------------------------------------------------------- issue */
    else if (s.page === "runs" && s.screen === "issue") {
      const itemSlug = s.selectedIssueSlug;
      const issueLayout = layout(s.selectedIssueRepo ?? l.repoRoot);
      const issue = itemSlug ? findIssue(issueLayout, itemSlug) : undefined;
      const issueRuns = allRuns.filter((run) => run.repoRoot === issueLayout.repoRoot);
      refreshIssueBranch(s, issueLayout, itemSlug, issueRuns, draw);
      const frame = renderIssue({
        cols, narrow, bodyH, theme, toast: s.toast,
        slug: itemSlug,
        issue: issue
          ? {
              slug: issue.slug,
              kind: issue.kind,
              status: effectiveStatus(issue, issueRuns),
              rel: issue.rel,
              priority: issue.priority,
              tags: issue.tags,
              depends: issue.depends,
              files: issue.files,
              branch: issue.branch,
              ...(issue.commit ? { commit: issue.commit } : {}),
              prompt: issue.prompt,
              acceptance: issue.acceptance,
            }
          : null,
        runs: issueRuns,
        branchState: s.issueBranch?.state ?? null,
        scroll: s.issueScroll,
      });
      s.issueScroll = frame.scroll;
      body = frame.body;
      actions = frame.actions;
      secondary = frame.secondary;
    }

    /* ------------------------------------------------------------- run */
    else if (s.page === "runs" && s.screen === "run") {
      const detail = runDetailData();
      if (!detail) {
        if (s.pendingRunAt > 0) {
          const waiting = Math.max(0, Math.round((Date.now() - s.pendingRunAt) / 1000));
          body = [`   Run starting... (awaiting record, ${waiting}s)`, "   Slow first starts are normal (worktree, fetch, catalogue)."];
        } else if (s.pendingRunStderr) {
          body = ["   Run did not start:", ...s.pendingRunStderr.split("\n").slice(-8).map((line) => `   ${line}`)];
        } else {
          body = ["   Run starting... (awaiting record)"]; // placeholder while pending
        }
          actions = ""; // no actions until run appears
      } else {
        const frame = renderRunDetail({
          cols, short, bodyH, theme,
          detail,
          scopedRuns,
          section: s.runSection,
          runScroll: s.runScroll,
          processSel: s.processSel,
          processFollow: s.processFollow,
          eventSel: s.eventSel,
          eventCursor: s.eventCursor,
          timelineFollow: s.timelineFollow,
          timelineVerbose: s.timelineVerbose,
          timelineHumanReadable: s.timelineHumanReadable,
          childSel: s.childSel,
          changeSel: s.changeSel,
          changeOpen: s.changeOpen,
          expanded: s.expanded,
          changes: currentChanges(detail),
          mapTokens: mapStatusTokens,
        });
        body = frame.body;
        runCwd = frame.runCwd;
        runHints = frame.runHints;
        footerMapTokens = frame.footerMapTokens;
        footerCtx = frame.footerCtx;
        s.runScroll = frame.runScroll;
        s.processSel = frame.processSel;
        s.eventSel = frame.eventSel;
        s.eventCursor = frame.eventCursor;
        s.eventSubKey = frame.eventSubKey;
        s.childSel = frame.childSel;
        s.changeSel = frame.changeSel;
        s.changeOpen = frame.changeOpen;
      }
    }

    /* ----------------------------------------------------------- answer */
    else if (s.screen === "answer") {
      const questions = s.answerQuestions.length > 0
        ? s.answerQuestions
        : (() => {
            const detail = runDetailData();
            const pending = detail ? pendingForRun(detail.summary) : null;
            return (pending ?? []).map((q, index) => ({
              questionId: q.questionId ?? "",
              header: q.header ?? `Question ${index + 1}`,
              text: q.text ?? "",
              options: q.options ?? [],
              ...(q.why ? { why: q.why } : {}),
            }));
          })();
      const frame = renderAnswer({
        cols,
        bodyH,
        questions: questions.map((q, index) => ({
          header: q.header,
          text: q.text,
          options: q.options,
          ...(q.why ? { why: q.why } : {}),
          answered: Boolean(s.answerTexts[index]?.trim()),
        })),
        active: Math.min(s.answerIndex, Math.max(0, questions.length - 1)),
        texts: s.answerTexts,
        plan: s.answerPlan,
        answerText: s.answerText,
        insert: s.answerInsert,
        colon: s.answerColon,
        scroll: s.answerScroll,
      });
      s.answerScroll = frame.scroll;
      body = frame.body;
      actions = frame.actions;
      secondary = frame.secondary;
    }

    /* ----------------------------------------------------- orchestrate */
    else if (s.screen === "orchestrate") {
      const orchRepo = s.orchestrateRepo ?? l.repoRoot;
      const orchState = readOrchestratorState(layout(orchRepo));
      // Counters cover only runs the orchestrator started for this repo.
      const orchCounters = orchestratorCounters(
        allRuns.filter((run) => run.repoRoot === orchRepo && orchState.startedRunIds.includes(run.id)),
      );
      const frame = renderOrchestrate({
        cols, narrow, bodyH, theme, toast: s.toast,
        repoRoot: orchRepo,
        active: orchState.active,
        settings: orchState.settings,
        sel: s.orchestrateSel,
        counters: orchCounters,
        preview: orchestratePreview(orchRepo, orchState.settings, configured),
      });
      body = frame.body;
      actions = frame.actions;
      secondary = frame.secondary;
    }

    /* ------------------------------------------------------------ prompt */
    else if (s.screen === "prompt") {
      const detail = runDetailData();
      const frame = renderPrompt({
        cols,
        bodyH,
        promptText: s.promptText,
        runId: detail ? detail.summary.id : "",
        running: detail ? detail.summary.status === "running" : false,
      });
      body = frame.body;
      actions = frame.actions;
      secondary = frame.secondary;
    }

    if (runDetailHeader && runCwd) header[1] = rightHeaderPath(cols, runCwd);

    // Nested-repo tracking status rides with the other footer health tokens.
    footerMapTokens = [...footerMapTokens, configToken];

    /* ------------------------------------------------------------ compose */
    if (s.searchMode) {
      actions = joinCommands([
        command("/", "Search", s.searchText || "…", C),
        command("Enter", "Apply", undefined, G),
        command("Esc", "Cancel", undefined, GR),
      ]);
      secondary = `${D}filters ${s.page} · type to edit${R}`;
    }
    const footerRows = renderFooterRows({
      cols, narrow, theme, screen: s.screen, hideFooter, runDetailHeader,
      runHints, extraActions, actions, secondary, secondaryStyled,
      footerCtx, footerMapTokens,
    });
    const commandRows = footerRows.commandRows;
    const secondaryRows = footerRows.secondaryRows;
    const bottomLines = footerRows.bottomLines;
    const footer = [...commandRows, ...secondaryRows, ...bottomLines];
    // Key legends sit on the near-black surface; trailing rows keep the footer band.
    const legendRows = commandRows.length;
    const bodySpace = Math.max(0, rows - header.length - footer.length);
    if (bottomAlign) {
      const block = bottomAlign.block.slice(-bodySpace);
      const room = Math.max(0, bodySpace - block.length);
      const above = bottomAlign.above.slice(0, room);
      body = [...above, ...Array.from({ length: room - above.length }, () => bottomAlign!.filler ?? ""), ...block];
    } else {
      body = body.slice(0, bodySpace);
      while (body.length < bodySpace) body.push("");
    }
    const frame = [...header, ...body, ...footer];
    while (frame.length < rows) frame.push("");
    const headerCount = header.length;
    const footerStart = headerCount + body.length;
    const output = frame.slice(0, rows).map((line, index) => {
      const fitted = fit(sanitizeLine(line), cols);
      if (index < headerCount) return background(fitted, headerTone);
      if (index >= footerStart) {
        const footerIndex = index - footerStart;
        return background(fitted, footerIndex < legendRows ? theme.bodyBg : footerBandTone || theme.footerBg);
      }
      // Every s.page body uses the theme body color, so the surface is controllable.
      return background(fitted, theme.bodyBg);
    });
    process.stdout.write(SYNC_ON + WRAP_OFF + HOME + output.join("\n") + CLEAR_BELOW + WRAP_ON + SYNC_OFF);
  };

  /* ------------------------------------------------------------- issue modal helpers */

  /* ------------------------------------------------------------- issue modal helpers */

  const startIssuePicker = () => {
    s.itemPick = "newrun";
    s.itemPickSel = 0;
    s.itemPickText = "";
  };

  const pickerIssues = () => {
    const needle = s.itemPickText.trim().toLowerCase();
    // Main-issue candidates only: actionable statuses. Done/researched
    // issues are references via the context tab, not link targets.
    const actionable = listIssues(layout(s.newRunRepo)).filter(
      (issue) => issue.status !== "done" && issue.status !== "researched",
    );
    if (!needle) return actionable;
    return actionable.filter((issue) =>
      `${issue.slug} ${issue.prompt} ${issue.status} ${issue.kind}`.toLowerCase().includes(needle),
    );
  };

  const chooseIssue = (issue: Issue) => {
    // One main issue per run, and it must be actionable. Done/researched
    // issues are references (context tab), never the thing the run works on.
    if (issue.status === "done" || issue.status === "researched") {
      notify(`${issue.slug} is ${issue.status} — add it as a reference from the context tab instead`);
      s.itemPick = null;
      return;
    }
    const previousPrompt = s.newrun.item ? findIssue(layout(s.newRunRepo), s.newrun.item)?.prompt ?? "" : "";
    const previousRel = s.newrun.item ? findIssue(layout(s.newRunRepo), s.newrun.item)?.rel : undefined;
    // Same human-override as startNewRun: a blocked idea must be back in
    // needs-research before the CLI's architect gate will accept the run.
    if (issue.status === "blocked" && issue.kind === "ideas") {
      moveIssue(layout(s.newRunRepo), issue.slug, "needs-research");
      notify(`${issue.slug} unblocked → needs-research`);
    }
    s.newrun.item = issue.slug;
    // Single main: drop the previous main's auto-include so it cannot linger
    // as a phantom reference.
    if (previousRel && previousRel !== issue.rel) s.newRunContextIncluded.delete(`issue:${previousRel}`);
    // The main issue decides the agent: a mismatched pair is never runnable,
    // so linking always follows the issue kind (ideas→architect, references→reference, else engineer).
    const wanted = issue.kind === "ideas" ? "architect" : issue.kind === "references" ? "reference" : "engineer";
    if (s.newrun.agent !== wanted) {
      s.newrun.agent = wanted;
    }
    if (!s.newrun.prompt.trim() || (previousPrompt && s.newrun.prompt === previousPrompt)) {
      s.newrun.prompt = issue.prompt || issue.slug;
    }
    s.newRunContextIncluded.add(`issue:${issue.rel}`);
    s.itemPick = null;
    notify(`linked ${issue.slug}; ${issue.status} · review ${issue.review}`);
  };

  const newRunWeights = () => {
    const ap: any = agentDefFor(s.newRunRepo);
    return ap ? axisWeights(s.newrun.agent, ap) : undefined;
  };

  const pickerModels = (): ModelPickerEntry[] => {
    const catalogue = loadCatalogue(layout(s.newRunRepo).catalogueFile);
    if (!catalogue) return [];
    const configured = new Set(
      providerStatuses(createModelsCollection())
        .filter((status) => status.configured)
        .map((status) => status.id),
    );
    const ap: any = agentDefFor(s.newRunRepo);
    const machine = (() => {
      try {
        return loadMachineConfig(layout(s.newRunRepo));
      } catch {
        return undefined;
      }
    })();
    if (!ap || !machine) return [];
    const effective = effectiveDefForRun(agentDefFor(s.newRunRepo));
    const availability = loadAvailability(l.home);
    const funded = fundedProviderIds(machine.providers);
    const weights = newRunWeights();
    const rows = filterModels(catalogue.models, {
      providers: configured,
      codingOnly: true,
      text: s.modelPickText,
      weights,
      sort: "fit",
    }).filter((row) => {
      const local = isLocalProviderID(row.providerID);
      if (s.newrun.tier === "local") return local;
      if (s.newrun.tier === "paid") return !local;
      return true;
    });
    const contextChars = (s.newRunPreviewCache?.context.chars ?? 0) + s.newrun.prompt.length + 2_000;
    const input = {
      agent: s.newrun.agent,
      agentDef: effective,
      machine,
      catalogue: rows,
      configuredProviders: configured,
      fundedProviders: funded,
      contextChars,
      tier: s.newrun.tier,
      availability,
    };
    const estimate = estimateTokens(contextChars, ap.expectedOutputTokens);
    const priceOf = (row: CatalogueRow): number =>
      effectiveCallCost(row, estimate.inputTokens, estimate.outputTokens, machine);
    const sortMode = s.modelPickSort;
    return rows
      .map((row): ModelPickerEntry => {
        const status = modelStatus(row, input);
        return {
          row,
          fit: (() => {
            const raw = weights ? capabilityFit(row.scores, weights) : row.scores.capability;
            return Number.isFinite(raw) ? raw : 0;
          })(),
          eligible: status.eligible,
          ...(status.eligible ? {} : { reason: status.reason }),
        };
      })
      .sort((a, b) => {
        if (a.eligible !== b.eligible) return a.eligible ? -1 : 1;
        if (sortMode === "price") {
          const cost = priceOf(a.row) - priceOf(b.row);
          if (cost !== 0) return cost;
          return b.fit - a.fit || a.row.key.localeCompare(b.row.key);
        }
        if (a.eligible) return b.fit - a.fit || a.row.key.localeCompare(b.row.key);
        const rank = modelReasonRank(a.reason) - modelReasonRank(b.reason);
        return rank || b.fit - a.fit || a.row.key.localeCompare(b.row.key);
      });
  };

  const startModelPicker = () => {
    s.modelPick = "newrun";
    s.modelPickText = "";
    s.modelPickEntries = pickerModels();
    const index = s.newrun.model
      ? s.modelPickEntries.findIndex((entry) => entry.row.key === s.newrun.model)
      : -1;
    s.modelPickSel = index >= 0 ? index + 1 : 0;
  };

  /**
   * Resolved model preview for the orchestration page: one model name per
   * role for the current tier (+ fallback) + minFit, resolved the same way the composer
   * preview resolves its model (resolveSelectionContext + pickWithContext).
   * Names are cached briefly so background redraws stay cheap; null means
   * the picker found no eligible model.
   */
  const orchestratePreview = (
    repoRoot: string,
    settings: OrchestratorSettings,
    configuredProviders: ReadonlySet<string>,
  ): { engineer: string | null; architect: string | null } => {
    const key = `${repoRoot}\0${settings.tier}\0${settings.engineerMinFit}\0${settings.architectMinFit}`;
    if (s.orchestratePreview && settings.tier2 === "none" && s.orchestratePreview.key === key && Date.now() - s.orchestratePreview.at < 5_000) {
      return { engineer: s.orchestratePreview.engineer, architect: s.orchestratePreview.architect };
    }
    const resolve = (role: string, minFit: number): string | null => {
      // The orchestrator passes --tier2 to its runs, so preview the same
      // sequence: tier one, then the fallback when tier one is exhausted.
      const tiers = [settings.tier, ...(settings.tier2 !== "none" && settings.tier2 !== settings.tier ? [settings.tier2] : [])];
      try {
        const orchLayout = layout(repoRoot);
        const machine = loadMachineConfig(orchLayout);
        const catalogue = loadCatalogue(orchLayout.catalogueFile);
        for (const tier of tiers) {
          const ctx = resolveSelectionContext({
            role,
            layout: orchLayout,
            machine,
            def: agentDef(orchLayout, role),
            tier,
            floors: { minFit },
          });
          const pick = pickWithContext(ctx, {
            agent: role,
            machine,
            catalogue: catalogue?.models ?? [],
            configuredProviders,
            availability: loadAvailability(l.home),
            fundedProviders: fundedProviderIds(machine.providers),
            contextChars: 0,
          });
          if (!("error" in pick)) return pick.selected.name;
        }
        return null;
      } catch {
        return null;
      }
    };
    const preview = {
      engineer: resolve("engineer", settings.engineerMinFit),
      architect: resolve("architect", settings.architectMinFit),
    };
    s.orchestratePreview = { key, at: Date.now(), ...preview };
    return preview;
  };

  /* ------------------------------------------------------- orchestrator */

  // The orchestrator ticks beside the 1s UI probes: ~5s scheduling passes
  // that act only while a repo's persisted `active` flag is set. Start/Stop
  // on the orchestration page watch/drop that repo; children spawned by
  // earlier ticks keep running as normal tracked runs.
  const orchestratorLoop = createOrchestratorLoop({
    home: l.home,
    // The orchestrator spawns runs in the background; suppress the jump so a
    // freshly started run never yanks focus away from the page being edited.
    launch: (args, repoRoot) => launch(args, repoRoot, false),
    changed: () => {
      if (!s.newRunInsert) draw();
    },
    onModelExhaustion: (_repoRoot, run) =>
      notify(
        `orchestrator stopped: run ${run.id.slice(-8)} exhausted all models — check tier/tier2 and provider keys before restarting`,
      ),
  });
  // Repos left active by a previous session resume scheduling on open.
  for (const repoRoot of listProjects(l.home)) {
    if (readOrchestratorState(layout(repoRoot)).active) orchestratorLoop.watch(repoRoot);
  }

  /* ------------------------------------------------------------- input */

  const keyCtx: KeyServices = {
    draw, notify, launch, openEditor, startNewRun, forkRun, resumeRun, regatesRun, answerRun,
    interrupt, startPrompt, submitPrompt, runDetailData, pendingForRun,
    cycleAgent, cycleAmbiguity, cycleMinFit, cycleFloors, cycleTier, cycleTier2,
    startIssuePicker, pickerIssues, chooseIssue,
    pickerModels, startModelPicker, buildNewRunArgs, submitNewRun,
    startNewIssue, startEditIssue, submitNewIssue,
    agentIsolates, searchSeed,
    startOrchestrator: (repoRoot) => orchestratorLoop.watch(repoRoot),
    stopOrchestrator: (repoRoot) => orchestratorLoop.drop(repoRoot),
    repoRoot: l.repoRoot,
  };

  const handleKey = (data: string) => {
    if (data === "\x03") {
      cleanup();
      process.exit(0);
    }

    // Text-entry modes take precedence over global navigation.
    if (s.screen === "delete") return handleDeleteKeys(s, keyCtx, data);
    if (s.screen === "answer") return handleAnswerKeys(s, keyCtx, data);
    if (s.screen === "prompt") return handlePromptKeys(s, keyCtx, data);
    if (s.screen === "newissue") return handleIssueComposerKeys(s, keyCtx, data);
    if (s.screen === "newrun") return handleComposerKeys(s, keyCtx, data);
    if (s.screen === "orchestrate") return handleOrchestrateKeys(s, keyCtx, data);

    if (s.searchMode) {
      if (data === "\x1b") { s.searchMode = false; s.searchText = ""; draw(); return; }
      if (data === "\r" || data === "\n") { applySearch(); draw(); return; }
      if (data === "\x7f" || data === "\b") { s.searchText = s.searchText.slice(0, -1); draw(); return; }
      if (!data.startsWith("\x1b")) { s.searchText += printable(data); draw(); return; }
      draw();
      return;
    }

    // Page switching.
    const tabIndex = Number(data);
    if (data.length === 1 && tabIndex >= 1 && tabIndex <= TABS.length) {
      s.page = TABS[tabIndex - 1]!.id as Page;
      s.screen = "list";
      s.searchText = "";
      draw();
      return;
    }
    if (data === "\t") {
      const index = TABS.findIndex((tab) => tab.id === s.page);
      s.page = TABS[(index + 1) % TABS.length]!.id as Page;
      s.screen = "list";
      s.searchText = "";
      draw();
      return;
    }
    if (data === "q") {
      if (s.screen !== "list") { s.screen = "list"; draw(); return; }
      if (s.page !== "runs") { s.page = "runs"; draw(); return; }
      cleanup();
      process.exit(0);
    }
    if (data === "\x1b") {
      if (s.screen !== "list") { s.screen = "list"; draw(); return; }
      if (s.page !== "runs") { s.page = "runs"; draw(); return; }
      cleanup();
      process.exit(0);
    }

    /* --------------------------------------------------------- runs keys */
    if (s.page === "runs" && s.screen === "list") return handleRunsListKeys(s, keyCtx, data);
    /* ------------------------------------------------------- issue keys */
    if (s.page === "runs" && s.screen === "issue") return handleIssueKeys(s, keyCtx, data);
    /* --------------------------------------------------------- run keys */
    if (s.page === "runs" && s.screen === "run") return handleRunKeys(s, keyCtx, data);

    /* ------------------------------------------------------- model keys */
    if (s.page === "models" && s.screen === "model") return handleModelKeys(s, keyCtx, data);
    /* ------------------------------------------------------- models list */
    if (s.page === "models") return handleModelsListKeys(s, keyCtx, data);
    /* ------------------------------------------------------- spend keys */
    if (s.page === "spend") return handleSpendKeys(s, keyCtx, data);
    /* ---------------------------------------------------- settings keys */
    if (s.page === "settings") return handleSettingsKeys(s, keyCtx, data);

    draw();
  };

  let pending = "";
  let pendingTimer: ReturnType<typeof setTimeout> | null = null;
  const flushPending = (): void => {
    if (pendingTimer !== null) { clearTimeout(pendingTimer); pendingTimer = null; }
    if (pending !== "") { pending = ""; handleKey(String.fromCharCode(27)); }
  };
  stdin.on("data", (chunk: string) => {
    const ESC = String.fromCharCode(27);
    const tailIncomplete = (tail: string): boolean => {
      if (tail.length === 0 || tail.charCodeAt(0) !== 27) return false;
      if (tail.length === 1) return true;
      const second = tail.charCodeAt(1);
      if (second === 91) {
        if (tail.length === 2) return true;
        for (let i = 2; i < tail.length; i++) {
          const c = tail.charCodeAt(i);
          if ((c >= 48 && c <= 57) || c === 59) continue;
          return false;
        }
        return true;
      }
      if (second === 79) return tail.length < 3;
      return false;
    };
    let data = pending !== "" ? pending + chunk : chunk;
    if (pending !== "") { pending = ""; if (pendingTimer !== null) { clearTimeout(pendingTimer); pendingTimer = null; } }
    if (data === ESC) {
      pending = data;
      if (pendingTimer !== null) clearTimeout(pendingTimer);
      pendingTimer = setTimeout(flushPending, 60);
      return;
    }
    if (data.charCodeAt(0) === 27 && tailIncomplete(data)) {
      pending = data;
      if (pendingTimer !== null) clearTimeout(pendingTimer);
      pendingTimer = setTimeout(flushPending, 60);
      return;
    }
    const escAt = data.indexOf(ESC);
    const lastEsc = data.lastIndexOf(ESC);
    if (escAt >= 0 && (data.charCodeAt(0) !== 27 || tailIncomplete(data) === false) && lastEsc > 0) {
      const tail = data.slice(lastEsc);
      if (tailIncomplete(tail)) {
        const head = data.slice(0, lastEsc);
        if (head !== "") {
          const headTextEntry =
            s.screen === "answer" ||
            s.screen === "prompt" ||
            s.searchMode ||
            (s.screen === "newrun" && (s.newRunInsert || s.modelPick !== null || s.itemPick !== null || s.newRunContextFiltering)) ||
            (s.screen === "newissue" && (s.newIssueInsert || s.newIssueFieldEdit !== null));
          if (headTextEntry && head.indexOf(ESC) === -1) handleKey(head);
          else for (const key of splitKeys(head)) handleKey(key);
        }
        pending = tail;
        if (pendingTimer !== null) clearTimeout(pendingTimer);
        pendingTimer = setTimeout(flushPending, 60);
        return;
      }
    }
    if (data !== chunk) {
      const textEntry2 =
        s.screen === "answer" ||
        s.screen === "prompt" ||
        s.searchMode ||
        (s.screen === "newrun" && (s.newRunInsert || s.modelPick !== null || s.itemPick !== null || s.newRunContextFiltering)) ||
        (s.screen === "newissue" && (s.newIssueInsert || s.newIssueFieldEdit !== null));
      if (textEntry2 && data.indexOf(ESC) === -1) handleKey(data);
      else for (const key of splitKeys(data)) handleKey(key);
      return;
    }
    // Terminal key repeat can deliver several keys in one read. Text entry
    // accepts the whole chunk (so pastes stay intact); navigation replays each
    // key so held j/k never get dropped.
    const textEntry =
      s.screen === "answer" ||
      s.screen === "prompt" ||
      s.searchMode ||
      (s.screen === "newrun" && (s.newRunInsert || s.modelPick !== null || s.itemPick !== null || s.newRunContextFiltering)) ||
      (s.screen === "newissue" && (s.newIssueInsert || s.newIssueFieldEdit !== null));
    if (textEntry && !chunk.includes("\x1b")) handleKey(chunk);
    else for (const key of splitKeys(chunk)) handleKey(key);
  });

  // Packet picker overlay is drawn after the s.page body by replacing the body
  // bottom; keeping it in the draw path above avoids another navigation mode.
  const drawWithPicker = () => {
    const original = draw;
    void original;
    draw();
  };
  void drawWithPicker;

  // Warm the LSP footer token asynchronously. Forcing a synchronous probe in
  // the first draw blocked navigation on a cold start (60ms locally, up to
  // the 2s probe timeout on a busy machine).
  void warmServerAvailability("typescript");

  // Nested-repo bootstrap off the render path: a cold start may clone or
  // create the sibling repo. The footer token updates when it settles.
  void ensureMetaRepo(l)
    .then((meta) => {
      configToken = metaRepoToken(meta.state);
      draw();
    })
    .catch(() => undefined);

  // No automatic availability probe timer: probes are manual evidence only.
  process.stdout.on("resize", draw);
  // Background refresh so run counts update without input. Skip while typing
  // so periodic redraws never clobber the composer.
  refreshTimer = setInterval(() => {
    const textEntry =
      s.screen === "answer" ||
      s.screen === "prompt" ||
      s.searchMode ||
      (s.screen === "newrun" && (s.newRunInsert || s.modelPick !== null || s.itemPick !== null || s.newRunContextFiltering)) ||
      (s.screen === "newissue" && (s.newIssueInsert || s.newIssueFieldEdit !== null));
    if (!textEntry) draw();
  }, 1000);
  draw();
  await new Promise(() => { /* run until exit */ });
}

/* ---------------------------------------------------------------- helpers */

