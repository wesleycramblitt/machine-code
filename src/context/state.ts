/**
 * machine_code — run state: facts, symbol map, changes, and a durable ledger.
 *
 * state.jsonl is the authoritative record. The live prompt is rendered from
 * this state plus the current step; the raw transcript is never replayed.
 */
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative } from "node:path";
import type { ProcessSupervisor } from "../processes/supervisor.js";
import { rangesOverlap } from "./symbols.js";
import { SymbolMap } from "./symbol-map.js";
import { ingestTurn as ingestTurnInto } from "./ingest.js";

/** Fallback bound on the model-facing state block; full facts remain in
 * state.jsonl. Runs pass a per-model budget instead, so this only binds
 * callers without one (file output, estimates). Overflow evicts oldest
 * findings first. */
const MAX_STATE_CHARS = 30_000;
/** One note is one conclusion; past this it is a summary and should be split. */
const NOTE_MAX_CHARS = 2_000;

export type FactKind = "finding" | "decision" | "change";

export interface PlanEntry {
  text: string;
  done: boolean;
}

export interface RunPlan {
  /** Fixed id so there is always exactly one plan. */
  id: string;
  steps: PlanEntry[];
  turn: number;
  status: "active" | "stale";
}
export type RefKind = "read" | "search" | "edit";

export interface Ref {
  path: string;
  range?: [number, number];
  symbol?: string;
  hash?: string;
  bytes?: number;
}

export interface Fact {
  id: string;
  kind: FactKind;
  text: string;
  refs: Ref[];
  turn: number;
  status: "active" | "stale";
  key: string;
}

export interface OpenQuestion {
  id: string;
  text: string;
  turn: number;
  status: "open" | "answered";
}

export interface RunState {
  version: 1;
  runId: string;
  goal: string;
  phase: "orient" | "target" | "act" | "verify" | "done";
  facts: Fact[];
  open: OpenQuestion[];
  plan: RunPlan | null;
  counters: { turn: number; steps: number };
}

/** Journal entry types for the append-only run-state log. Facts carry the
 * model's durable knowledge (findings, decisions, changes); the symbol map
 * carries what it has seen. */

type Entry =
  | { type: "init"; runId: string; goal: string }
  | { type: "fact"; fact: Fact }
  | { type: "stale"; id: string }
  | { type: "resolve"; id: string }
  | { type: "next"; text: string; turn?: number }
  | { type: "phase"; phase: RunState["phase"] }
  | { type: "open"; question: OpenQuestion }
  | { type: "turn"; turn: number }
  | { type: "plan"; plan: RunPlan };

interface EventSink {
  dir: string;
  id: string;
  event(type: string, data?: Record<string, unknown>): void;
}

export interface StateStoreOptions {
  runDir: string;
  runId: string;
  goal: string;
  /** Repository/worktree root for map dirty markers. */
  repoRoot?: string;
  recorder?: EventSink;
  /** Optional run supervisor for the synchronous git-status safety net. */
  processes?: ProcessSupervisor;
}

function sha1(text: string): string {
  return createHash("sha1").update(text).digest("hex");
}

/** Step identity for plan merging: whitespace- and case-insensitive text. */
function stepKey(text: string): string {
  return text.replace(/\s+/g, " ").trim().toLowerCase();
}

/**
 * Word-set overlap between two notes, used to fold reworded duplicates of the
 * same conclusion. Short notes (< 8 meaningful words) never fold: at that
 * length two different conclusions look alike.
 */
function noteSimilarity(a: string, b: string): number {
  const words = (text: string): Set<string> =>
    new Set(text.toLowerCase().split(/[^a-z0-9]+/).filter((word) => word.length > 2));
  const wa = words(a);
  const wb = words(b);
  if (wa.size < 8 || wb.size < 8) return 0;
  let shared = 0;
  for (const word of wa) if (wb.has(word)) shared += 1;
  return shared / (wa.size + wb.size - shared);
}


function num(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? Math.floor(value) : fallback;
}

function parseRef(value: string): Ref {
  const match = /^(.*?):(\d+)(?:-(\d+))?$/.exec(value);
  if (!match) return { path: value };
  const start = Number(match[2]);
  const end = match[3] ? Number(match[3]) : start;
  return { path: match[1]!, range: [start, Math.max(start, end)] };
}

function refLabel(ref: Ref): string {
  const range = ref.range ? `:${ref.range[0]}-${ref.range[1]}` : "";
  const symbol = ref.symbol ? ` (${ref.symbol})` : "";
  return `${ref.path}${range}${symbol}`;
}

function writeTextAtomic(file: string, text: string): void {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  try {
    writeFileSync(tmp, text, "utf8");
    renameSync(tmp, file);
  } catch (error) {
    try { rmSync(tmp, { force: true }); } catch { /* best effort */ }
    throw error;
  }
}

export class RunStateStore {
  readonly runDir: string;
  readonly runId: string;
  readonly repoRoot?: string;
  private readonly recorder?: EventSink;
  private readonly processes?: ProcessSupervisor;
  private state: RunState;
  private sequence = 0;
  private readonly symbolMap: SymbolMap;

  constructor(options: StateStoreOptions) {
    this.runDir = options.runDir;
    this.runId = options.runId;
    this.repoRoot = options.repoRoot;
    this.recorder = options.recorder;
    this.processes = options.processes;
    this.symbolMap = new SymbolMap({
      repoRoot: options.repoRoot,
      currentTurn: () => this.currentTurn(),
      addReadFact: (ref, turn, excerptText) => this.addReadFact(ref, turn, excerptText),
    });
    this.state = {
      version: 1,
      runId: options.runId,
      goal: options.goal,
      phase: "orient",
      facts: [],
      open: [],
      plan: null,
      counters: { turn: 0, steps: 0 },
    };
    this.load();
  }

  seedFiles(paths: readonly string[], turn = 0): void {
    this.symbolMap.seedFiles(paths, turn);
  }

  seedHints(entries: ReadonlyArray<{ path: string; range: [number, number] }>, turn = 0): void {
    this.symbolMap.seedHints(entries, turn);
  }

  renderSymbols(maxChars?: number): string {
    return this.symbolMap.renderSymbols(maxChars);
  }

  get symbols(): SymbolMap {
    return this.symbolMap;
  }

  appendTurn(turn: number): void {
    this.append({ type: "turn", turn });
  }

  activeFacts(): number {
    return this.state.facts.filter((fact) => fact.status === "active").length;
  }

  event(type: string, data?: Record<string, unknown>): void {
    this.recorder?.event(type, data);
  }

  save(): void {
    this.saveMarkdown();
  }

  ingestTurn(
    input: readonly unknown[],
    turn: number,
    actor?: { agent?: string; model?: string },
  ): { changed: boolean } {
    return ingestTurnInto(this, input, turn, actor);
  }

  get path(): string {
    return join(this.runDir, "state.jsonl");
  }

  get markdownPath(): string {
    return join(this.runDir, "state.md");
  }

  load(): void {
    const file = this.path;
    if (!existsSync(file)) {
      this.append({ type: "init", runId: this.runId, goal: this.state.goal });
      this.saveMarkdown();
      return;
    }
    for (const line of readFileSync(file, "utf8").split("\n")) {
      if (!line.trim()) continue;
      try {
        const entry = JSON.parse(line) as Entry;
        this.apply(entry);
      } catch {
        // A malformed ledger line must not break the run.
      }
    }
    for (const fact of this.state.facts) {
      const match = /^f_(\d+)$/.exec(fact.id);
      if (match) this.sequence = Math.max(this.sequence, Number(match[1]) + 1);
    }
    this.saveMarkdown();
  }

  getState(): Readonly<RunState> {
    return this.state;
  }

  currentTurn(): number {
    return this.state.counters.turn + 1;
  }

  private id(): string {
    return `f_${this.sequence++}`;
  }

  private append(entry: Entry): void {
    mkdirSync(this.runDir, { recursive: true });
    appendFileSync(this.path, `${JSON.stringify(entry)}\n`, "utf8");
    this.apply(entry);
  }

  private apply(entry: Entry): void {
    switch (entry.type) {
      case "init":
        this.state.runId = entry.runId;
        this.state.goal = entry.goal;
        break;
      case "fact": {
        const fact = entry.fact;
        if (fact.kind === "change") {
          const changed = fact.refs[0];
          const changedPath = changed?.path;
          const changedRange = changed?.range;
          const overlaps = (ref: Ref): boolean =>
            Boolean(changedPath) &&
            ref.path === changedPath &&
            (!changedRange || !ref.range || rangesOverlap(ref.range, changedRange));
          for (const existing of this.state.facts) {
            if (existing.status !== "active") continue;
            if (existing.key === fact.key) existing.status = "stale";
            if (existing.refs.some(overlaps)) {
              const newHash = changed?.hash;
              if (!newHash || existing.refs.some((ref) => overlaps(ref) && ref.hash !== newHash)) {
                existing.status = "stale";
              }
            }
          }
        }
        const same = this.state.facts.find((existing) => existing.status === "active" && existing.key === fact.key);
        if (same) {
          same.text = fact.text;
          same.refs = fact.refs;
          same.turn = fact.turn;
        } else {
          this.state.facts.push({ ...fact, status: "active" });
        }
        break;
      }
      case "stale": {
        const fact = this.state.facts.find((item) => item.id === entry.id);
        if (fact) fact.status = "stale";
        break;
      }
      case "resolve": {
        const fact = this.state.facts.find((item) => item.id === entry.id);
        if (fact) fact.status = "stale";
        const open = this.state.open.find((item) => item.id === entry.id);
        if (open) open.status = "answered";
        break;
      }
      case "phase":
        this.state.phase = entry.phase;
        break;
      case "open":
        this.state.open.push({ ...entry.question });
        break;
      case "turn":
        this.state.counters.turn = Math.max(this.state.counters.turn, entry.turn);
        this.state.counters.steps += 1;
        break;
      case "plan": {
        // A re-set plan never regresses a step. Models re-send the whole list
        // (often with done:false) after re-reading, and losing the checkmarks
        // restarts work that was already finished.
        const previousDone = new Set(
          (this.state.plan?.steps ?? [])
            .filter((step) => step.done)
            .map((step) => stepKey(step.text)),
        );
        this.state.plan = {
          ...entry.plan,
          steps: entry.plan.steps.map((step) =>
            step.done || previousDone.has(stepKey(step.text)) ? { ...step, done: true } : step,
          ),
        };
        break;
      }
    }
  }

  note(kind: "finding" | "decision" | "open", text: string, refs: string[] = [], turn?: number): void {
    const clean = text.replace(/\s+/g, " ").trim();
    if (!clean) return;
    const at = turn ?? this.currentTurn();
    if (kind === "open") {
      const text = clean;
      this.append({
        type: "open",
        question: { id: `q_${sha1(clean).slice(0, 10)}`, text, turn: at, status: "open" },
      });
      this.saveMarkdown();
      return;
    }
    const refsParsed = refs.map(parseRef);
    // One note is one conclusion. A cap keeps a single note from eating the
    // block; the cap is generous enough for a real conclusion and announced
    // when it bites, so the model splits into batch notes instead of trimming.
    const capped = clean.length > NOTE_MAX_CHARS
      ? `${clean.slice(0, NOTE_MAX_CHARS)}…[truncated at ${NOTE_MAX_CHARS}; split into several notes]`
      : clean;
    const key = `${kind}:${sha1(`${clean}\0${refsParsed.map((ref) => ref.path).join("\0")}`)}`;
    // The same conclusion reworded is not new knowledge. Fold it into the
    // existing note (latest wording wins) so the block cannot echo itself back
    // and the model stops re-deriving what it already recorded. Refs must
    // match: the same words about different files are different findings.
    const refKey = refsParsed.map((ref) => ref.path).sort().join("\0");
    const duplicate = this.state.facts.find(
      (fact) =>
        fact.status === "active" &&
        fact.kind === kind &&
        fact.refs.map((ref) => ref.path).sort().join("\0") === refKey &&
        noteSimilarity(fact.text, capped) >= 0.8,
    );
    if (duplicate) {
      duplicate.text = capped;
      duplicate.turn = at;
      this.recorder?.event("state_note_folded", { turn: at, kind, id: duplicate.id });
      this.saveMarkdown();
      return;
    }
    this.append({
      type: "fact",
      fact: {
        id: this.id(),
        kind,
        text: capped,
        refs: refsParsed,
        turn: at,
        status: "active",
        key,
      },
    });
    this.recorder?.event("state_note", { turn: at, kind, bytes: clean.length });
    this.saveMarkdown();
  }

  forget(id: string): boolean {
    const fact = this.state.facts.find((item) => item.id === id);
    const open = this.state.open.find((item) => item.id === id);
    if (!fact && !open) return false;
    this.append({ type: "resolve", id });
    this.saveMarkdown();
    return true;
  }

  setPhase(phase: RunState["phase"]): void {
    this.append({ type: "phase", phase });
  }

  /**
   * Set or update the run's durable plan checklist. The plan is a
   * fixed list of steps with done/not-done status. The model calls
   * this at the start of a non-trivial change (or when the issue
   * does not name every step) and updates it as work completes.
   *
   * There is always exactly one plan: calling this replaces the
   * previous one entirely. Set `steps` to `[]` to clear the plan.
   */
  setPlan(steps: Array<{ text: string; done: boolean }>, turn?: number): void {
    const at = turn ?? this.currentTurn();
    const plan: RunPlan = {
      id: "plan",
      steps,
      turn: at,
      status: "active",
    };
    this.append({ type: "plan", plan });
    this.recorder?.event("state_plan", { turn: at, steps: steps.length, done: steps.filter((s) => s.done).length });
  }

  addReadFact(ref: Ref, turn: number, excerptText = ""): void {
    const key = `read:${ref.path}:${ref.range?.join("-") ?? ""}:${ref.hash ?? ""}`;
    this.append({
      type: "fact",
      fact: {
        id: this.id(),
        kind: "finding",
        text: `read ${refLabel(ref)}${excerptText ? `: ${excerptText}` : ""}`,
        refs: [ref],
        turn,
        status: "active",
        key,
      },
    });
  }

  /** Asked-and-answered user decisions (ask tool). Same store path as manual
   * decision notes, so auto-ingested answers render identically. */
  addDecisionFact(text: string, turn: number): void {
    this.note("decision", text, [], turn);
  }

  addSearchFact(query: string, refs: Ref[], turn: number, hits = ""): void {
    const key = `search:${sha1(query)}`;
    const normalized = refs.slice(0, 10).map((ref): Ref =>
      this.repoRoot && isAbsolute(ref.path)
        ? { ...ref, path: relative(this.repoRoot, ref.path) }
        : ref,
    );
    this.append({
      type: "fact",
      fact: {
        id: this.id(),
        kind: "finding",
        text: `search "${query}" -> ${refs.length} ref${refs.length === 1 ? "" : "s"}${hits ? `: ${hits}` : ""}`,
        refs: normalized,
        turn,
        status: "active",
        key,
      },
    });
  }

  addCommandFact(name: string, ok: boolean, turn: number, excerptText = ""): void {
    this.append({
      type: "fact",
      fact: {
        id: this.id(),
        kind: "finding",
        text: `command ${name}: ${ok ? "ok" : "error"}${excerptText ? `: ${excerptText}` : ""}`,
        refs: [],
        turn,
        status: "active",
        key: `command:${name}:${ok}`,
      },
    });
  }

  private ignoredStatusPath(path: string): boolean {
    if (path === ".machine_code" || path.startsWith(".machine_code/")) return true;
    if (!this.repoRoot) return false;
    const runPrefix = relative(this.repoRoot, this.runDir).split("\\").join("/");
    if (!runPrefix || runPrefix.startsWith("..")) return false;
    return path === runPrefix || path.startsWith(`${runPrefix}/`);
  }




  addChangeFact(
    path: string,
    ref: Ref,
    turn: number,
    summary: string,
    change?: { agent?: string; model?: string; tool?: string; detail?: string },
  ): void {
    const label = ref.range ? `${path}:${ref.range[0]}-${ref.range[1]}` : path;
    this.append({
      type: "fact",
      fact: {
        id: this.id(),
        kind: "change",
        text: `change ${label}: ${summary.replace(/\s+/g, " ").trim().slice(0, 160)}`,
        refs: [{ ...ref, path }],
        turn,
        status: "active",
        key: `change:${path}`,
      },
    });
  }

  /** Ingest the assistant message and its tool results once per completed turn. */

  /** Current change summary as a stat block.
   *
   * Diffed against HEAD: the worktree branch starts at the run's base ref
   * and the agent never commits, so HEAD is the original state and this
   * block is the cumulative change since the run began — staged and
   * unstaged — plus untracked files. Stat only, no patch bytes: the full
   * diff is one `core:diff` call away, scoped by path when needed. */
  renderWorkspace(): string {
    if (!this.repoRoot) return "";
    try {
      const diffArgs = ["-C", this.repoRoot, "diff", "HEAD", "--stat", "--no-color"];
      const untrackedArgs = ["-C", this.repoRoot, "ls-files", "--others", "--exclude-standard"];

      let diffOutput: string;
      let untrackedOutput: string;
      if (this.processes) {
        const diff = this.processes.runSync("git", diffArgs,
          { cwd: this.repoRoot, timeoutMs: 5_000, origin: "tool", name: "git:workspace-diff" });
        diffOutput = diff.status === 0 ? diff.stdout : "";
        const untracked = this.processes.runSync("git", untrackedArgs,
          { cwd: this.repoRoot, timeoutMs: 3_000, origin: "tool", name: "git:workspace-untracked" });
        untrackedOutput = untracked.status === 0 ? untracked.stdout : "";
      } else {
        diffOutput = execFileSync("git", diffArgs, { encoding: "utf8", timeout: 5_000 });
        untrackedOutput = execFileSync("git", untrackedArgs, { encoding: "utf8", timeout: 3_000 });
      }

      const patch = diffOutput.trim();
      const untracked = untrackedOutput.trim().split("\n").filter(Boolean);
      if (!patch && untracked.length === 0) return "";

      const lines: string[] = ["<workspace>", "Changed files since the run started (stat only):"];
      if (patch) lines.push("", patch);
      if (untracked.length > 0) {
        lines.push("", `untracked files (${untracked.length}):`);
        for (const path of untracked) lines.push(`  ${path}`);
      }
      lines.push("</workspace>");
      return lines.join("\n");
    } catch {
      return "";
    }
  }

  /** Compact model-facing state block: decisions, findings, and open questions.
   *
   * The block is bounded by the model's state share, and the model owns the
   * pruning: over budget it renders ids beside every note and names the notes
   * it withheld, so one `context {action:"forget", ids:[…]}` call fixes it.
   * Nothing is rewritten or summarised; withholding is a view limit only.
   */
  renderBlock(maxChars = MAX_STATE_CHARS): string {
    const active = this.state.facts.filter((fact) => fact.status === "active");
    const newestFirst = <T>(list: readonly T[]): T[] => [...list].reverse();
    const isReceipt = (fact: (typeof active)[number]): boolean =>
      fact.key.startsWith("read:") || fact.key.startsWith("search:") || fact.key.startsWith("command:");
    let decisions = newestFirst(active.filter((fact) => fact.kind === "decision"));
    let findings = newestFirst(active.filter((fact) => fact.kind === "finding" && !isReceipt(fact)));
    const changes = active.filter((fact) => fact.kind === "change");
    const open = this.state.open.filter((question) => question.status === "open");

    const build = (showIds: boolean, withheld: number, hiddenIds: string[]): string => {
      const runChanges = changes.filter((fact) => !fact.key.startsWith("change:git:"));
      // Verify only asks for a repair when a gate actually failed. Otherwise
      // it invites a finish-loop: "fix any gate output, then call finish
      // again" after a passing gate reads as unfinished business forever.
      const gateFailed = active.some(
        (fact) => fact.key.startsWith("command:gate:") && fact.key.endsWith(":false"),
      );
      const next = this.state.phase === "done"
        ? "finished"
        : this.state.phase === "verify"
          ? gateFailed
            ? "fix the failing gate output, then call finish again"
            : "call finish when the deliverable is met"
          : "make the smallest change that satisfies the issue, then call finish";
      const plan = this.state.plan;
      const lines: string[] = ["<run-state>", `Phase: ${this.state.phase} · next: ${next}`];
      const summaryParts: string[] = [];
      if (plan && plan.status === "active" && plan.steps.length > 0) {
        summaryParts.push(`${plan.steps.filter((step) => step.done).length}/${plan.steps.length} plan steps done`);
      }
      if (findings.length > 0) summaryParts.push(`${findings.length} findings`);
      if (decisions.length > 0) summaryParts.push(`${decisions.length} decisions`);
      if (open.length > 0) summaryParts.push(`${open.length} open`);
      if (summaryParts.length > 0) lines.push(`Summary: ${summaryParts.join(" · ")}`);
      if (withheld > 0) {
        lines.push(
          `⚠ ${withheld} note(s) withheld for the state budget — prune what you no longer need: ` +
            `context {action:"forget", ids:[${hiddenIds.slice(0, 6).join(", ")}${hiddenIds.length > 6 ? ", …" : ""}]}`,
        );
      }
      if (plan && plan.status === "active" && plan.steps.length > 0) {
        lines.push(`Plan (${plan.steps.filter((step) => step.done).length}/${plan.steps.length} steps):`);
        for (const step of plan.steps) lines.push(step.done ? `  [x] ${step.text}` : `  [ ] ${step.text}`);
      }
      const line = (fact: (typeof active)[number]): string =>
        showIds ? `- [${fact.id}] ${fact.text}` : `- ${fact.text}`;
      if (decisions.length > 0) {
        lines.push("Decisions:");
        for (const fact of decisions) lines.push(line(fact));
      }
      if (findings.length > 0) {
        lines.push("Findings:");
        for (const fact of findings) lines.push(line(fact));
      }
      if (runChanges.length > 0) {
        lines.push("Changes:");
        for (const fact of newestFirst(runChanges)) lines.push(`- ${fact.text}`);
      }
      const externalChanges = changes.filter((fact) => !runChanges.includes(fact));
      if (externalChanges.length > 0) {
        lines.push("Tree changes (not from this run):");
        for (const fact of newestFirst(externalChanges)) lines.push(`- ${fact.text}`);
      }
      if (open.length > 0) {
        lines.push("Open:");
        for (const question of newestFirst(open)) lines.push(`- ${question.text}`);
      }
      lines.push("</run-state>");
      return lines.join("\n");
    };

    const plain = build(false, 0, []);
    if (plain.length <= maxChars) return plain;

    // Over budget: switch to id-bearing lines so the model can name what to
    // forget, then withhold oldest findings, then oldest decisions. The plan
    // and open questions always stay.
    let withheld = 0;
    const hidden: string[] = [];
    const render = (): string => build(true, withheld, hidden);
    let block = render();
    while (block.length > maxChars && findings.length > 0) {
      const dropped = findings.pop();
      if (dropped) hidden.push(dropped.id);
      withheld += 1;
      block = render();
    }
    while (block.length > maxChars && decisions.length > 0) {
      const dropped = decisions.pop();
      if (dropped) hidden.push(dropped.id);
      withheld += 1;
      block = render();
    }
    return block;
  }

  renderMarkdown(): string {
    return `# Run state: ${this.state.runId}\nPhase: ${this.state.phase}\nGoal: ${this.state.goal}\n\n${this.renderBlock()}\n`;
  }

  saveMarkdown(): void {
    writeTextAtomic(this.markdownPath, this.renderMarkdown());
  }
}
