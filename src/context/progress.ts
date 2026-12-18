/**
 * machine_code — turn progress accounting.
 *
 * The loop is shared by every role, but "progress" is not universal: an
 * engineer advances by editing a file, while an architect advances by
 * creating or updating an issue and a reference agent advances by writing the
 * store. Counting only edit/write/finish made every read-only role look idle
 * and pushed it to call tools it does not have. Each role declares its real
 * progress actions in `[loop]` (data/agents/*.toml).
 */
import type { AgentLoopConfig } from "../agents.js";

export interface ToolCallLike {
  name: string;
  arguments?: unknown;
}

function commandName(call: ToolCallLike): string {
  const args = call.arguments;
  if (!args || typeof args !== "object" || Array.isArray(args)) return "";
  const name = (args as Record<string, unknown>).name;
  return typeof name === "string" ? name : "";
}

function commandMatches(patterns: readonly string[], name: string): boolean {
  if (!name) return false;
  // `reference:*` means any reference command; an exact name means that one.
  return patterns.some((pattern) =>
    pattern.endsWith("*") ? name.startsWith(pattern.slice(0, -1)) : name === pattern,
  );
}

/** True when a turn actually advanced the role's work. */
export function isMaterialProgress(calls: readonly ToolCallLike[], loop: AgentLoopConfig): boolean {
  return calls.some((call) => {
    if (!loop.progressTools.includes(call.name)) return false;
    // The command tool is a dispatcher: only the configured commands count.
    // An empty command list means any command counts (useful for a reference
    // role whose write commands are discovered dynamically).
    if (call.name !== "command" || loop.progressCommands.length === 0) return true;
    return commandMatches(loop.progressCommands, commandName(call));
  });
}

/** Human-readable actions for a role's nudge. */
export function progressActions(loop: AgentLoopConfig): string {
  const labels: string[] = [];
  for (const tool of loop.progressTools) {
    if (tool === "finish") continue;
    if (tool === "edit") labels.push("edit a file");
    else if (tool === "write") labels.push("write a file");
    else if (tool === "command") {
      const commands = loop.progressCommands;
      labels.push(
        commands.length > 0
          ? `run ${commands.join(" / ")} with the command tool`
          : "run a command",
      );
    } else if (tool === "ask") labels.push("ask the user");
    else labels.push(tool);
  }
  return labels.join(", ");
}

/** Nudge for a run that has only read/recorded for several turns. */
export function progressNudge(streak: number, loop: AgentLoopConfig): string {
  const actions = progressActions(loop);
  const advance = actions ? `${actions}, then call finish` : "call finish";
  if (loop.nudge) {
    return loop.nudge
      .replace(/\{streak\}/g, String(streak))
      .replace(/\{actions\}/g, actions || "finish");
  }
  return (
    `${streak} turn${streak === 1 ? "" : "s"} since the last material action. ` +
    `Advance the work now: ${advance}. ` +
    `Reads are bookkeeping. A note is not a turn either: carry it in the same message as the edit it explains.`
  );
}

/** Intervention for a query repeated often enough to be a read loop. */
export function repeatReadNudge(
  count: number,
  label: string,
  handle: string,
  loop: AgentLoopConfig,
): string {
  const actions = progressActions(loop);
  return (
    `You have issued the same inspect call ${count} times (${label}). ` +
    `The current body is re-served in <evidence> under ${handle} — stop re-reading: ` +
    `${actions ? `${actions} or ` : ""}call finish. Prune unrelated handles with ` +
    '`context {action:"forget", evidence:[handle]}` if the section is full.'
  );
}
