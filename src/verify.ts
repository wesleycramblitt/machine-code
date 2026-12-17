/**
 * machine_code — acceptance gates (runner-owned).
 *
 * Resolved from the issue plus repo defaults; executed by the runner after
 * Build (or after a Sudo mutation). Model assertions never complete a task.
 * Commands are named, typed manifests dispatched through the command registry
 * — never shell strings.
 */
import { allCommands, runCommand, type CommandContext, type CommandSpec } from "./commands/registry.js";
import { vcsSyncCommand } from "./commands/vcs.js";
import { gateCommand } from "./gates-config.js";
import type { Layout } from "./paths.js";
import type { TaskPacket } from "./packet.js";

export interface GateResult {
  command: string;
  args: Record<string, unknown>;
  passed: boolean;
  output: string;
  durationMs: number;
  /** A non-fatal note, e.g. a build gate skipped because gates.toml is empty. */
  warning?: string;
}

/** A gate absent from gates.toml has nothing to run: a fresh/small repo should
 * still complete. Keys map the gate command name to its gates.toml key. */
const GATE_KEYS: Record<string, "build" | "test"> = {
  "gate:build": "build",
  "gate:test": "test",
};

export interface GateResolution {
  gates: GateSpec[];
  reason: string;
}

export interface GateSpec {
  command: string;
  args: Record<string, unknown>;
  required: boolean;
  /** Stop the gate sequence when this gate fails (later gates would run on a
   * tree that is not ready, e.g. build after an unresolved sync conflict). */
  stopOnFailure?: boolean;
}

/**
 * Commands available to gate dispatch: the normal registry plus the
 * runner-owned sync gate. `vcs:sync` is deliberately absent from the agent's
 * `allCommands` map, so every gate path must add it explicitly. Regates used
 * the plain map and dispatched `vcs:sync` as an unknown command.
 */
export function gateCommandMap(
  layout: Layout,
  scriptsRoot: string = layout.repoRoot,
): Map<string, CommandSpec> {
  const map = allCommands(layout, { scriptsRoot });
  map.set(vcsSyncCommand.name, vcsSyncCommand);
  return map;
}

/** Runner-owned gate that merges the base branch into the worktree before
 * build/test. It is injected by the run paths, not declared in the issue. */
export const SYNC_GATE: GateSpec = {
  command: "vcs:sync",
  args: {},
  required: true,
  stopOnFailure: true,
};

/** Put the sync gate first: build/test must run on the tree that will land. */
export function withSyncGate(gates: readonly GateSpec[], baseBranch?: string): GateSpec[] {
  return [{ ...SYNC_GATE, args: baseBranch ? { base: baseBranch } : {} }, ...gates];
}

/**
 * Resolve the gate set from the issue's declared acceptance commands.
 * Only the issue's explicit acceptance list is used. No implicit gates.
 * If the issue has no acceptance, the change completes directly.
 *
 * Older gate names — `script:build`/`script:test` and `make:build`/`make:test`
 * — are normalized to `gate:build`/`gate:test`, which read their shell text
 * from `.machine_code/gates.toml`. Stored issues keep working, but the command
 * text now comes from the nested repo, never a Makefile.
 */
export function resolveGates(
  packet: TaskPacket,
  _commands?: ReadonlyMap<string, CommandSpec>,
): GateSpec[] {
  // A curation run proves curation, never a build. This override keeps an
  // idea or reference artefact on its own gate even when an older issue file
  // still carries a build/test acceptance from before the invariant existed.
  if (packet.kind === "ideas") {
    return [{ command: "issue-curation:verify", args: {}, required: true }];
  }
  if (packet.kind === "references") {
    return [{ command: "reference:verify", args: {}, required: true }];
  }
  const normalize = (command: string): string => {
    if (command === "script:build" || command === "make:build") return "gate:build";
    if (command === "script:test" || command === "make:test") return "gate:test";
    return command;
  };
  return packet.acceptance.map((a) => ({
    command: normalize(a.command),
    args: a.args ?? {},
    required: true,
  }));
}

/**
 * Parse one `post:` entry: `script:<name> [argv…]` (whitespace-split;
 * argv tokens carry no commas or quotes — entries are comma-separated
 * in the issue header). Throws on anything that is not a script name.
 */
export function parsePostEntry(entry: string): { command: string; argv: string[] } {
  const tokens = entry.trim().split(/\s+/).filter(Boolean);
  const [command = "", ...argv] = tokens;
  if (!/^script:[a-z0-9][a-z0-9._-]*$/i.test(command)) {
    throw new Error(
      `bad post script ${JSON.stringify(entry.trim())}: entries must be script:<name> [argv…]`,
    );
  }
  return { command, argv };
}

/**
 * Resolve an issue's post-merge scripts. Runner-owned like gates, but
 * they run after the merge (see runIssuePostScripts) and consist solely
 * of repo scripts: work that must always run after this issue's changes
 * land (a sync, a release, …), declared per issue. This complements —
 * never replaces — scripts the engineer creates and runs as part of its
 * own work mid-run. Ideas and references never merge implementation
 * work, so they never run post scripts. Sequential by construction
 * (stopOnFailure): a later entry must not run after an earlier failure.
 */
export function resolvePostScripts(packet: TaskPacket): GateSpec[] {
  if (packet.kind === "ideas" || packet.kind === "references") return [];
  return (packet.post ?? []).map((entry) => {
    if (!/^script:[a-z0-9][a-z0-9._-]*$/i.test(entry.command)) {
      throw new Error(
        `bad post script ${JSON.stringify(entry.command)}: entries must be script:<name> [argv…]`,
      );
    }
    return {
      command: entry.command,
      args: entry.args ?? {},
      required: true,
      stopOnFailure: true,
    };
  });
}

/** Full failure log for the repair pass. Exit code is the contract. */
export function gateFailureText(results: readonly GateResult[]): string {
  return results
    .filter((result) => !result.passed)
    .map((result) => `$ ${result.command}\n${result.output.trim() || "(no output)"}`)
    .join("\n\n");
}

export async function runGates(
  gates: GateSpec[],
  ctx: CommandContext,
): Promise<{ results: GateResult[]; passed: boolean }> {
  const results: GateResult[] = [];
  for (const gate of gates) {
    const start = Date.now();
    // A build/test gate with no command in gates.toml succeeds with a warning:
    // there is no gate surface to run, and failing would block every small or
    // new repo that has not configured one yet.
    const gateKey = GATE_KEYS[gate.command];
    if (gateKey && !gateCommand(ctx.repoRoot ?? ctx.root, gateKey)) {
      const warning = `${gate.command}: skipped, no ${gateKey} command in gates.toml`;
      results.push({
        command: gate.command,
        args: gate.args,
        passed: true,
        output: warning,
        durationMs: 0,
        warning,
      });
      continue;
    }
    let output = "";
    let isError = true;
    try {
      const result = await runCommand(gate.command, gate.args, ctx);
      output = result.text;
      isError = result.isError;
    } catch (error) {
      output = (error as Error).message;
    }
    results.push({
      command: gate.command,
      args: gate.args,
      passed: !isError,
      output,
      durationMs: Date.now() - start,
    });
    if (isError && gate.stopOnFailure) break;
  }
  return { results, passed: results.every((r) => r.passed) };
}
