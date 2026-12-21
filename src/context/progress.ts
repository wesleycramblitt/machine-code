/**
 * machine_code — turn progress accounting.
 *
 * The loop is shared by every role, but "progress" is not universal: an
 * engineer advances by editing a file, while an architect advances by
 * creating or updating an issue and a reference agent advances by writing the
 * store. Each role declares its real progress actions in `[loop]`
 * (data/agents/*.toml); progressActions names them in the one message that
 * needs them (a tool the role does not have).
 */
import type { AgentLoopConfig } from "../agents.js";

/** Human-readable actions for a role's progress contract. */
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
