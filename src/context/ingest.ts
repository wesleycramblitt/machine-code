/**
 * machine_code — turn ingestion.
 *
 * Parses one completed assistant/tool step into facts and the symbol map.
 * Kept separate from the state ledger so parsing rules and memory rules can
 * be read and tested independently.
 */
import type { SymbolMap } from "./symbol-map.js";
import { contentHash } from "./symbol-map.js";
import type { Ref } from "./state.js";
import { editRange, excerpt, inline, lineCount, str, textOf, toolCalls } from "./text.js";

/** Issue commands that mutate the issue set: tracked as change facts so they
 * appear in the run-state "Changes:" block every turn. */
const ISSUE_CHANGE_COMMANDS = new Set(["issue:create", "issue:update", "issue:delete"]);

/** Extracts the issue file path from an issue command result text. */
const issuePathFromResult = (text: string): string | null => {
  const match = /(?:created|updated|deleted) (\.machine_code\/issues\/[^\s]+)/.exec(text);
  return match && match[1] ? match[1] : null;
};

export interface IngestHost {
  repoRoot?: string;
  symbols: SymbolMap;
  addReadFact(ref: Ref, turn: number, excerptText?: string): void;
  addSearchFact(query: string, refs: Ref[], turn: number, hits?: string): void;
  addCommandFact(name: string, ok: boolean, turn: number, excerptText?: string): void;
  addChangeFact(
    path: string,
    ref: Ref,
    turn: number,
    summary: string,
    change?: { agent?: string; model?: string; tool?: string; detail?: string },
  ): void;
  /** Asked-and-answered user decisions (ask tool): the durable record that
   * keeps answered scope questions answered after the 2-turn transcript
   * window drops them. */
  addDecisionFact(text: string, turn: number): void;
  setPhase(phase: "orient" | "target" | "act" | "verify" | "done"): void;
  appendTurn(turn: number): void;
  activeFacts(): number;
  event(type: string, data?: Record<string, unknown>): void;
  save(): void;
}

export function ingestTurn(
  host: IngestHost,
  input: readonly unknown[],
  turn: number,
  actor?: { agent?: string; model?: string },
): { changed: boolean } {
    const messages = input as readonly Record<string, unknown>[];
    let assistantIndex = -1;
    for (let i = messages.length - 1; i >= 0; i--) {
      if (messages[i]?.role === "assistant") {
        assistantIndex = i;
        break;
      }
    }
    if (assistantIndex < 0) return { changed: false };
    const assistant = messages[assistantIndex]!;
    // Keep assistant prose for change intent, but do not store it as a state
    // finding. Models write orientation chatter ("I'll start by...") that
    // crowds out the tool evidence in the state block.
    const assistantText = textOf(assistant).replace(/\s+/g, " ").trim();

    const calls = toolCalls(assistant);
    let changed = false;
    let commandName = "";
    let verified = false;

    for (const message of messages.slice(assistantIndex + 1)) {
      if (message.role !== "toolResult") continue;
      const toolName = str(message.toolName) ?? "tool";
      const call = calls.get(str(message.toolCallId) ?? "");
      const args = call?.args ?? {};
      if (toolName === "context") continue;
      // Harness guard errors are not research evidence. Ingesting them would
      // turn warning text into working-set paths.
      if (message.isError === true && toolName !== "command") continue;
      const resultText = textOf(message);
      const path = str(args.path);
      const hash = contentHash(resultText);

      if (toolName === "search" || toolName === "map") {
        const action = str(args.action) ?? "overview";
        const mode =
          toolName === "map"
            ? action === "overview"
              ? "map"
              : action === "outline" || action === "sections"
                ? "outline"
                : action
            : str(args.mode) ?? "text";
        const paths = Array.isArray(args.paths)
          ? args.paths.filter((item): item is string => typeof item === "string").join(",")
          : "";
        const query = str(args.pattern) ?? str(args.path) ?? paths;
        const found: Ref[] = [];
        if (mode === "files") {
          for (const line of resultText.split("\n")) {
            const path = line.trim();
            if (!path || path.startsWith("no ") || path.startsWith("[")) continue;
            found.push({ path });
            if (found.length >= 10) break;
          }
        } else if (mode === "outline") {
          const match = /^(.+?) \(\d+ lines\)/.exec(resultText.trimStart());
          if (match) found.push({ path: match[1]!.trim() });
        } else if (mode === "map") {
          let root = "";
          for (const line of resultText.split("\n")) {
            const dir = /^(\S+\/) \(\d+ files\)/.exec(line.trim());
            if (dir) {
              root = dir[1]!;
              found.push({ path: root });
            } else {
              const file = /^\s+(\S+) \(\d+\)/.exec(line);
              if (file && root) found.push({ path: `${root}${file[1]}` });
            }
            if (found.length >= 10) break;
          }
        } else {
          for (const line of resultText.split("\n")) {
            const match = /^([^:\n]+):(\d+)(?::\d+)?/.exec(line.trim());
            if (!match) continue;
            found.push({ path: match[1]!, range: [Number(match[2]), Number(match[2])] });
            if (found.length >= 10) break;
          }
        }
        const hits = found
          .slice(0, 3)
          .map((ref) => `${ref.path}${ref.range ? `:${ref.range[0]}` : ""}`)
          .join(", ");
        host.addSearchFact(mode === "text" ? query : `${mode} ${query}`.trim(), found, turn, hits);
      } else if (toolName === "inspect") {
        const query = str(args.query) ?? str(args.name) ?? str(args.path) ?? "";
        const mode = /mode="(file|symbol|directory|find)"/.exec(resultText)?.[1] ?? "find";
        const found: Ref[] = [];
        let current: string | null = null;
        for (const line of resultText.split("\n")) {
          const header = /^### (.+?): (\d+)-(\d+) of \d+ lines/.exec(line.trim());
          if (header) {
            current = header[1]!;
            const ref = { path: current, range: [Number(header[2]), Number(header[3])] as [number, number] };
            found.push(ref);
            host.symbols.addSeen(current, false, turn);
            if (mode === "symbol" && query && !query.includes("/") && !query.includes(" ")) {
              host.symbols.addSymbol(current, query, ref.range, turn);
            }
            continue;
          }
          const section = /^## (.+?) — .*\[match: /.exec(line.trim());
          if (section) {
            current = section[1]!;
            found.push({ path: current });
            continue;
          }
          const evidence = /^  "[^"]+" → \S+ (\S+) \((\d+)-(\d+)\)/.exec(line);
          if (evidence && current) {
            const range: [number, number] = [Number(evidence[2]), Number(evidence[3])];
            host.symbols.addSeen(current, false, turn);
            host.symbols.addSymbol(current, evidence[1]!, range, turn);
            continue;
          }
        }
        if ((mode === "file" || mode === "symbol") && found.length === 0 && str(args.path)) {
          const ref = { path: str(args.path)! };
          found.push(ref);
          host.symbols.addSeen(ref.path, false, turn);
        }
        if (mode === "file" || mode === "symbol") {
          const ref = found[0];
          if (ref) host.addReadFact({ ...ref, hash, bytes: Buffer.byteLength(resultText, "utf8") }, turn, excerpt(resultText));
        } else if (found.length > 0) {
          const hits = found.slice(0, 3).map((ref) => `${ref.path}${ref.range ? `:${ref.range[0]}` : ""}`).join(", ");
          host.addSearchFact(query || mode, found.slice(0, 10), turn, hits);
        }
      } else if (toolName === "command") {
        // describe/list are reads. Only run executes a gate or mutates the
        // tree; treating introspection as verification put runs into a test
        // loop before they made a single edit.
        if ((str(args.action) ?? "run") !== "run") continue;
        commandName = str(args.name) ?? "command";
        host.addCommandFact(commandName, message.isError !== true, turn, excerpt(resultText));
        // Only a gate is verification. A read-only status call or a mkdir is
        // not: marking any command "verified" parked runs in the verify phase
        // ("fix any gate output, then call finish again") with nothing to fix.
        if (commandName.startsWith("gate:")) verified = true;
        // Issue curation is not worktree mutation, but it IS a run change:
        // record create/update/delete as change facts so they show up in the
        // run-state "Changes:" block every turn — the architect sees exactly
        // what it changed without taking notes (notes are for semantic memory).
        if (!message.isError && ISSUE_CHANGE_COMMANDS.has(commandName)) {
          const issuePath = issuePathFromResult(resultText);
          if (issuePath) {
            const ref: Ref = { path: issuePath };
            host.addChangeFact(issuePath, ref, turn, resultText, {
              ...actor,
              tool: commandName,
              detail: resultText,
            });
          }
        }
      } else if (toolName === "ask") {
        // Asked-and-answered scope decisions must survive the 2-turn
        // transcript window even when the model never writes the note the
        // skill asks for (observed: 6 answers, 0 notes, same question asked
        // 3 times). Auto-ingest keeps every later state block aware.
        if (message.isError === true) continue;
        const answer = textOf(message).trim();
        if (!answer) continue;
        const clip = (value: string): string => (value.length > 2_000 ? `${value.slice(0, 1_997)}…` : value);
        const batch = Array.isArray(args.questions)
          ? args.questions
              .map((entry) =>
                entry && typeof entry === "object" ? str((entry as Record<string, unknown>).question) : undefined,
              )
              .filter((text): text is string => Boolean(text))
          : [];
        if (batch.length > 0) {
          // The tool result is numbered A1:, A2:, … Pair each answer with its
          // question; unparseable text becomes one combined fact instead.
          const pairs = new Map<number, string>();
          for (const line of answer.split("\n")) {
            const match = /^A(\d+):\s?(.*)$/.exec(line);
            if (match) pairs.set(Number(match[1]), match[2] ?? "");
            else {
              const last = [...pairs.keys()].at(-1);
              if (last !== undefined) pairs.set(last, `${pairs.get(last)}\n${line}`);
            }
          }
          if (pairs.size > 0) {
            batch.forEach((question, index) => {
              host.addDecisionFact(`Q: ${question} → A: ${clip(pairs.get(index + 1) ?? "(no answer)")}`, turn);
            });
          } else {
            host.addDecisionFact(`Q: ${batch.join(" | ")} → A: ${clip(answer)}`, turn);
          }
          continue;
        }
        const question = str(args.question);
        if (!question) continue;
        host.addDecisionFact(`Q: ${question} → A: ${clip(answer)}`, turn);
      } else if ((toolName === "edit" || toolName === "write") && path) {
        if (message.isError === true) continue;
        const oldText = str(args.oldString) ?? "";
        const newText = str(args.newString) ?? "";
        const content = str(args.content) ?? "";
        const range = toolName === "edit" ? editRange(host.repoRoot, path, newText) : undefined;
        const ref: Ref = { path, ...(range ? { range } : {}) };
        const delta =
          toolName === "edit"
            ? `edit ${lineCount(oldText)}->${lineCount(newText)} lines (${oldText.length}->${newText.length} chars)`
            : `write ${Buffer.byteLength(content, "utf8")} bytes`;
        const intent = assistantText ? ` · intent: ${inline(assistantText)}` : "";
        host.addChangeFact(path, ref, turn, resultText, {
          ...actor,
          tool: toolName,
          detail: `${resultText} · ${delta}${intent}`,
        });
        changed = true;
      }
    }

    // Workspace changes are rendered by the workspace block from git diff
    // at prompt time. No parallel git change fact tracking needed.

    if (changed) host.setPhase("act");
    else if (verified) host.setPhase("verify");
    host.appendTurn(turn);
    host.event("context_ingested", {
      turn,
      facts: host.activeFacts(),
      symbols: host.symbols.entries.size,
    });
    host.save();
    return { changed };
  }
