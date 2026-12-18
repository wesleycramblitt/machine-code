/**
 * machine_code — TUI state.
 *
 * Every piece of mutable TUI state lives in one struct, created by
 * `createTuiState`. Render screens take what they need as props and return
 * cursor updates in their frames; key handlers mutate the struct and redraw.
 * Nothing here touches the terminal — this is pure data.
 */
import type { Layout } from "../paths.js";
import type { ProviderStatus } from "../models.js";
import type { RunSummary } from "../state/runs.js";
import type { ChangeSummary } from "../report/run.js";
import type { CatalogueDocument, CatalogueRow } from "../catalogue/types.js";
import type { AvailabilityState } from "../availability.js";
import type { MachineConfig } from "../config.js";
import type { ContextPreview } from "../context/preview.js";
import type { IssueBranchState } from "../tasks/issue.js";
import type { SkillMode } from "../context/references.js";
import type { ModelSort } from "../catalogue/query.js";
import type { RunGroup } from "./runs.js";
import type { ComposerSortMode } from "./screens/composer/types.js";
import type { DeleteTarget } from "./screens/delete.js";
import type { RunSection } from "./screens/run-detail/types.js";
import type { ForkedRunSettings } from "./fork.js";
import type { ModelPickerEntry } from "./format.js";

export type Page = "runs" | "models" | "spend" | "settings";
export type Screen = "list" | "run" | "newrun" | "newissue" | "answer" | "prompt" | "model" | "delete" | "issue" | "orchestrate";
/** Runs list repo scope: every known repo, or the TUI cwd only. */
export type RunsRepoScope = "all" | "cwd";

export type NewRunState = ForkedRunSettings;

/** One question of a pending ask batch, as the answer screen edits it. */
export interface AnswerQuestionState {
  questionId: string;
  header: string;
  text: string;
  options: string[];
  why?: string;
}

export const ISSUE_KIND_CYCLE = ["ideas", "features", "bugs", "references"] as const;
export const ISSUE_PRIORITY_CYCLE = ["low", "medium", "high"] as const;
export const ISSUE_VERIFICATION_CYCLE = ["direct", "verified"] as const;

export interface NewIssueSettings {
  kind: "ideas" | "features" | "bugs" | "references";
  priority: "low" | "medium" | "high";
  /** Comma-separated acceptance gates — only for features/bugs. */
  acceptance: string;
  /** Comma-separated tags. */
  tags: string;
  /** Comma-separated depends slugs. */
  depends: string;
  /** Comma-separated repo-relative files/globs this issue expects to touch. */
  files: string;
  /** Comma-separated keywords. */
  keywords: string;
  /** Comma-separated post-merge scripts (`script:<name> [args]`). */
  post: string;
  /** Comma-separated script names allowed for this issue's runs only. */
  allow: string;
  verification: "direct" | "verified";
  review: "none" | "human";
  /** Prompt text (issue body). */
  prompt: string;
}

export interface RunDetail {
  layout: Layout;
  summary: RunSummary;
  events: import("../state/runs.js").RunEvent[];
  dir: string;
  /** Acceptance gate commands this run proves at close, resolved from the attached issue. */
  acceptanceGates: string[];
}

/** Composer seed when a run is started from an issue row. */
export interface NewRunSeed {
  /** Role to preselect (architect for idea rows, engineer for features/bugs). */
  agent?: string;
  /** Default prompt; editable in the composer. */
  prompt?: string;
  /** Skill names forced to include for this seed. */
  skills?: string[];
  /** Issue slug. */
  item?: string;
  /** Issue slugs to pre-select as reference context on the new run. */
  references?: string[];
}


export interface TuiState {
  page: Page;
  screen: Screen;
  runsRepoScope: RunsRepoScope;
  runsText: string;
  runsGroup: RunGroup;
  runsSel: number;
  runsScroll: number;
  runsAttention: boolean;
  /** Runs-page collapse overrides by row id; unset rows use their default. */
  collapsed: Map<string, boolean>;
  modelText: string;
  modelGroup: "provider" | "family" | "none";
  modelSort: ModelSort;
  modelsAll: boolean;
  
  modelsCoding: boolean;
  modelSel: number;
  modelScroll: number;
  probingModels: Set<string>;
  /** Collapsed model groups (provider/family key). Headers are cursor stops. */
  modelCollapsed: Set<string>;
  /** Cursor stops in render order: group headers plus visible model rows. */
  modelDisplay: Array<{ kind: "header"; key: string } | { kind: "row"; key: string; row: CatalogueRow }>;
  /** Index of the last row Enter opened, so the list can restore it exactly. */
  lastOpenedModelKey: string | null;
  selectedModelKey: string | null;
  /** Catalogue + provider cache: the 1MB models.json stays parsed across frames. */
  catalogueCache: { mtime: number; doc: CatalogueDocument | null } | null;
  statusesCache: { at: number; statuses: ProviderStatus[] } | null;
  /** Spend window in hours; 0 means all time. */
  spendHoursWindow: number;
  spendBy: "provider" | "model" | "day" | "agent" | "project";
  spendScroll: number;
  settingsSel: number;
  settingsScroll: number;
  selectedRunId: string | null;
  selectedIssueSlug: string | null;
  selectedIssueRepo: string | null;
  /** Repo root for the orchestration page (null = none open). */
  orchestrateRepo: string | null;
  issueScroll: number;
  /** Cached branch probe for the open issue screen (null when none is open). */
  issueBranch: { slug: string; repoRoot: string; runsSig: string; state: IssueBranchState | null } | null;
  /** Selected settings row on the orchestration page. */
  orchestrateSel: number;
  /** `:` starts the two-key `:!` start/stop command. */
  orchestrateColon: boolean;
  /** `r` armed: the next `b` resets the open issue's branch to origin main. */
  issueResetArm: boolean;
  /** Resolved model preview cache: names per role, keyed by repo+tier+floors. */
  orchestratePreview: { key: string; at: number; engineer: string | null; architect: string | null } | null;
  /** Run or issue awaiting final confirmation on the delete screen. */
  deleteTarget: DeleteTarget | undefined;
  deleteReturn: Screen;
  deletingRuns: Set<string>;
  runSection: RunSection;
  runScroll: number;
  /** Selected changed-file row in the changes section (index into ChangeSummary.files). */
  changeSel: number;
  /** Index of the changed file whose full diff is open (null = file list). */
  changeOpen: number | null;
  processSel: number;
  processFollow: boolean;
  /** Line index into the rendered timeline (the cursor row). */
  eventSel: number;
  /** Event index currently under the cursor row (float). */
  eventCursor: number;
  /** Sub-section toggle key under the cursor (null = whole-block toggle). */
  eventSubKey: string | null;
  /** Follow the newest timeline event; j/k turns it off. */
  timelineFollow: boolean;
  /** Show routine internals in the timeline. */
  timelineVerbose: boolean;
  /** True: human-readable grouped timeline; false: raw per-event records. */
  timelineHumanReadable: boolean;
  childSel: number;
  expanded: Set<string>;
  changesCache: { runId: string; at: number; data: ChangeSummary } | null;
  newrun: NewRunState;
  newRunRepo: string;
  /** Parent run id when the composer was opened with fork[f]. */
  newRunParentId: string | null;
  itemPick: "newrun" | null;
  itemPickSel: number;
  itemPickText: string;
  /** Cursor column (code units) inside the issue-picker filter text. */
  itemPickCursor: number;
  modelPick: "newrun" | null;
  modelPickSel: number;
  modelPickText: string;
  /** Cursor column (code units) inside the model-picker filter text. */
  modelPickCursor: number;
  /** Picker sort: role fit (default) or estimated per-call price. */
  modelPickSort: "fit" | "price";
  modelPickEntries: ModelPickerEntry[];
  /** New-run prompt is modal: navigation keys are disabled while true. */
  newRunInsert: boolean;
  /** Esc is armed to leave with an unsaved prompt; modal confirm before `screen = "list"`. */
  newRunConfirm: boolean;
  /** Cursor column (code units) inside the new-run prompt for insert mode. */
  newRunCursor: number;
  /** `:` starts the two-key `:!` start command. */
  newRunColon: boolean;
  newRunContextTab: number;
  newRunContextItem: number;
  /** Key of the row the cursor is anchored to; the render resolves it to an index each frame so toggles cannot move the cursor to a different row. */
  newRunContextItemKey: string | null;
  newRunContextItemKeys: string[];
  newRunContextItemAvailable: boolean[];
  newRunContextSectionKey: string;
  /** `/` filters the active context tab's rows by substring. */
  newRunContextFilter: string;
  /** Cursor column (code units) inside the context-tab filter text. */
  newRunContextFilterCursor: number;
  newRunContextFiltering: boolean;
  newRunContextExcluded: Set<string>;
  newRunContextIncluded: Set<string>;
  /** Issues-tab select mode: one primary work item vs N references. */
  newRunIssueMode: "primary" | "reference";
  /** Sort mode for the active context tab: default build order, selected-first, or recent-first. */
  newRunSortMode: ComposerSortMode;
  /** Explicit per-skill mode choices (include | on-demand | exclude). */
  newRunSkillModes: Map<string, SkillMode>;
  /** Modes as rendered this frame (single source for space-cycling). */
  newRunSkillShown: Map<string, SkillMode>;
  /** Skills the selected agent requires at minimum "on-demand" (cannot be excluded). */
  newRunRequiredSkills: string[];
  /**
   * Static inputs to the new-run preview (policy, catalogue, provider status,
   * context files) are expensive to reload on every keystroke, so they are
   * cached and only the prompt length is applied per frame.
   */
  newRunPreviewCache: {
    key: string;
    at: number;
    context: ContextPreview;
    machine?: MachineConfig;
    catalogue: CatalogueDocument | null;
    configured: Set<string>;
    availability: AvailabilityState;
  } | null;
  /** New-issue composer settings. */
  newIssue: NewIssueSettings;
  /** Repo root for the new issue. */
  newIssueRepo: string;
  /** Scripts allowed for the next run only ("Allow once"). Trust is config. */
  newRunScriptAllow: Set<string>;
  /** Prompt insert mode. */
  newIssueInsert: boolean;
  /** Esc confirm before leaving unsaved prompt. */
  newIssueConfirm: boolean;
  /** Cursor column in prompt (reserved for future use). */
  newIssueCursor: number;
  /** `:` starts the `:!` create command. */
  newIssueColon: boolean;
  /** Name of the field being edited inline (null = not editing). */
  newIssueFieldEdit: string | null;
  /** Cursor column (code units) inside the field being edited inline. */
  newIssueFieldCursor: number;
  /** Original value of the field being edited, for cancel. */
  newIssueFieldUndo: string | undefined;
  /** Edit target: slug/kind/status of the issue being updated (null = creating). */
  newIssueEdit: { slug: string; kind: string; status: string } | null;
  answerText: string;
  answerQuestionId: string;
  answerOptions: string[];
  /** Questions in the current ask batch, in batch order. */
  answerQuestions: AnswerQuestionState[];
  /** Draft answer per question, indexed like answerQuestions. */
  answerTexts: string[];
  /** Active question tab. */
  answerIndex: number;
  /** Detailed plan attached to the ask, shown above the questions. */
  answerPlan: string;
  /** Typing into the active answer (p enters, Esc leaves). */
  answerInsert: boolean;
  /** `:` was pressed; the next key is a command (`!` submits). */
  answerColon: boolean;
  answerScroll: number;
  /** Prompt text typed on the prompt-injection screen. */
  promptText: string;
  searchMode: boolean;
  searchText: string;
  toast: string;
  toastAt: number;
  pendingRunAt: number;
  /** Fast repaints while waiting for a fresh run record. */
  pendingFastTimer: ReturnType<typeof setInterval> | null;
  /** Tailed child stderr while waiting for a fresh run record (startup diagnostics). */
  pendingRunStderr: string;
  /** Slow-startup notice already shown for the pending run. */
  pendingRunWarned: boolean;
}

export function createTuiState(repoRoot: string): TuiState {
  return {
    page: "runs",
    screen: "list",
    runsRepoScope: "cwd",
    runsText: "",
    runsGroup: "all",
    runsSel: 0,
    runsScroll: 0,
    runsAttention: false,
    collapsed: new Map<string, boolean>(),
    modelText: "",
    modelGroup: "provider",
    modelSort: "capability",
    modelsAll: false,
    
    modelsCoding: true,
    modelSel: 0,
    modelScroll: 0,
    probingModels: new Set<string>(),
    modelCollapsed: new Set<string>(),
    modelDisplay: [],
    lastOpenedModelKey: null,
    selectedModelKey: null,
    catalogueCache: null,
    statusesCache: null,
    spendHoursWindow: 24,
    spendBy: "provider",
    spendScroll: 0,
    settingsSel: 0,
    settingsScroll: 0,
    selectedRunId: null,
    selectedIssueSlug: null,
    selectedIssueRepo: null,
    issueScroll: 0,
    issueBranch: null,
    orchestrateRepo: null,
    orchestrateSel: 0,
    orchestrateColon: false,
    issueResetArm: false,
    orchestratePreview: null,
    deleteTarget: undefined,
    deleteReturn: "list",
    deletingRuns: new Set<string>(),
    runSection: "overview",
    runScroll: 0,
    changeSel: 0,
    changeOpen: null,
    processSel: 0,
    processFollow: false,
    eventSel: 0,
    eventCursor: 0,
    eventSubKey: null,
    timelineFollow: true,
    timelineVerbose: false,
    timelineHumanReadable: true,
    childSel: 0,
    expanded: new Set<string>(),
    changesCache: null,
    newrun: {
      agent: "architect",
      approval: "human",
      ambiguity: "ambiguous",
      tier: "paid",
      tier2: "none",
      minFit: undefined,
      floors: "role",
      prompt: "",
    },
    newRunRepo: repoRoot,
    newRunParentId: null,
    itemPick: null,
    itemPickSel: 0,
    itemPickText: "",
    itemPickCursor: 0,
    modelPick: null,
    modelPickSel: 0,
    modelPickText: "",
    modelPickCursor: 0,
    modelPickSort: "fit",
    modelPickEntries: [],
    newRunInsert: false,
    newRunConfirm: false,
    newRunCursor: 0,
    newRunColon: false,
    newRunContextTab: 0,
    newRunContextItem: 0,
    newRunContextItemKey: null,
    newRunContextItemKeys: [],
    newRunContextItemAvailable: [],
    newRunContextSectionKey: "",
    newRunContextFilter: "",
    newRunContextFilterCursor: 0,
    newRunContextFiltering: false,
    newRunContextExcluded: new Set<string>(),
    newRunContextIncluded: new Set<string>(),
    newRunIssueMode: "primary",
    newRunSortMode: "default",
    newRunSkillModes: new Map<string, SkillMode>(),
    newRunSkillShown: new Map<string, SkillMode>(),
    newRunRequiredSkills: [],
    newRunScriptAllow: new Set(),
    newRunPreviewCache: null,
    newIssue: {
      kind: "features",
      priority: "medium",
      acceptance: "build",
      tags: "",
      depends: "",
      files: "",
      keywords: "",
      allow: "",
      post: "",
      verification: "direct",
      review: "none",
      prompt: "",
    },
    newIssueRepo: repoRoot,
    newIssueInsert: false,
    newIssueConfirm: false,
    newIssueCursor: 0,
    newIssueColon: false,
    newIssueFieldEdit: null,
    newIssueFieldCursor: 0,
    newIssueFieldUndo: undefined,
    newIssueEdit: null,
    answerText: "",
    answerQuestionId: "",
    answerOptions: [],
    answerQuestions: [],
    answerTexts: [],
    answerIndex: 0,
    answerPlan: "",
    answerInsert: false,
    answerColon: false,
    answerScroll: 0,
    promptText: "",
    searchMode: false,
    searchText: "",
    toast: "",
    toastAt: 0,
    pendingRunAt: 0,
    pendingFastTimer: null,
    pendingRunStderr: "",
    pendingRunWarned: false,
  };
}
