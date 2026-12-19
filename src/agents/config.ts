/**
 * machine_code — agent configuration: defaults plus overrides.
 *
 * Each agent role declares its own defaults (approval, ambiguity) in its TOML
 * file. Machine config, repo policy, and run flags layer on top.
 * Only two config fields exist: approval (human|agent) and ambiguity
 * (plan|ambiguous|autonomous).
 */
import type { AgentConfigOverrides } from "../config.js";
import { agentDef, hasModePrompt, roleDefaultMode, roleDefaults as roleDefaultsData, roleModes, type AgentDef, type AgentName } from "../agents.js";
import type { Layout } from "../paths.js";
import { hasGate } from "../gates-config.js";
import { repoRulesPrompt } from "../rules.js";
import type { CoreToolName } from "../tools/index.js";
import { capabilitiesFor, type Capability } from "../policy/capabilities.js";

export type ApprovalMode = "human" | "agent";

/**
 * How much planning and clarification happens before (and during) work.
 *
 * plan       clarify the whole plan, then implement the approved plan
 * ambiguous  plan, but ask only where a decision is genuinely ambiguous
 * autonomous plan and build without asking; record assumptions
 */
export type AmbiguityMode = "plan" | "ambiguous" | "autonomous";

export interface AgentConfig {
  approval: ApprovalMode;
  ambiguity: AmbiguityMode;
}

/** Canonical modes, in TUI cycle order. */
export const AMBIGUITY_MODES: readonly AmbiguityMode[] = ["plan", "ambiguous", "autonomous"];

/** Accept only a canonical mode; anything else (old run records included)
 *  falls back to the role/current setting. */
export function normalizeAmbiguity(value: unknown, fallback: AmbiguityMode = "ambiguous"): AmbiguityMode {
  return typeof value === "string" && (AMBIGUITY_MODES as readonly string[]).includes(value)
    ? (value as AmbiguityMode)
    : fallback;
}

function roleDefaults(name: AgentName): AgentConfig {
  const raw = roleDefaultsData(name);
  return {
    approval: raw.approval === "agent" ? "agent" : "human",
    ambiguity: normalizeAmbiguity(raw.ambiguity),
  };
}

export interface ResolveInput {
  role: AgentName;
  /** Machine config [agents.<role>] overrides. */
  machineOverrides?: AgentConfigOverrides;
  /** Run-level explicit overrides (CLI flags). */
  runOverrides?: Partial<AgentConfig>;
}

/**
 * Precedence: run flag → repo policy → machine config → role default.
 */
export function resolveAgentConfig(input: ResolveInput): AgentConfig {
  const config: AgentConfig = { ...roleDefaults(input.role) };

  const layers: Array<AgentConfigOverrides | undefined> = [
    machineOverridesToConfig(input.machineOverrides),
  ];
  for (const layer of layers) {
    if (!layer) continue;
    if (layer.approval === "human" || layer.approval === "agent") config.approval = layer.approval as ApprovalMode;
    if (layer.ambiguity !== undefined) config.ambiguity = normalizeAmbiguity(layer.ambiguity, config.ambiguity);
  }

  // Run-level overrides win over everything.
  if (input.runOverrides) {
    if (input.runOverrides.approval !== undefined) config.approval = input.runOverrides.approval;
    if (input.runOverrides.ambiguity !== undefined) config.ambiguity = normalizeAmbiguity(input.runOverrides.ambiguity);
  }
  return config;
}

function machineOverridesToConfig(o: AgentConfigOverrides | undefined): AgentConfigOverrides | undefined {
  if (!o) return undefined;
  const hasAny = Object.values(o).some((v) => v !== undefined);
  return hasAny ? { ...o } : undefined;
}

/* ------------------------------------------------------------ ambiguity */

const AMBIGUITY_PROMPTS: Record<AmbiguityMode, string> = {
  plan:
    "Planning policy PLAN: before implementing, write the complete plan and clarify every open decision in ONE ask (the plan plus all questions batched). The harness adds the approval question and keeps every mutating tool blocked until the plan is approved. Implement only the approved plan; do not expand scope.",
  ambiguous:
    "Planning policy AMBIGUOUS: plan the work, but ask only when a decision materially changes scope, files, or acceptance. Record every other decision as an assumption, then implement.",
  autonomous:
    "Planning policy AUTONOMOUS: infer intent. Do not ask. Choose the smallest defensible scope, record each assumption, and continue. Stop only when the task cannot proceed without an external fact.",
};

const AMBIGUITY_PROMPTS_NO_ASK: Record<AmbiguityMode, string> = {
  plan:
    "Planning policy PLAN: write the complete plan. If a decision blocks the work, stop and report the plan plus the open questions. Do not expand scope.",
  ambiguous:
    "Planning policy AMBIGUOUS: plan the work. If a decision materially changes the work, stop and report it; otherwise record the assumption and implement.",
  autonomous:
    "Planning policy AUTONOMOUS: infer intent. Do not ask. Choose the smallest defensible scope, record each assumption, and continue. Stop only when the task cannot proceed without an external fact.",
};

export function ambiguityPrompt(mode: AmbiguityMode, askAvailable = true): string {
  return askAvailable ? AMBIGUITY_PROMPTS[mode] : AMBIGUITY_PROMPTS_NO_ASK[mode];
}

/** `ask` is available in both planning modes — never in autonomous. */
export function askEnabled(config: AgentConfig): boolean {
  return config.ambiguity !== "autonomous";
}

/* ------------------------------------------------------ prompt composition */

export function composePrompt(
  def: AgentDef,
  config: AgentConfig,
  tools: readonly CoreToolName[],
): string {
  const ask = askEnabled(config) && tools.includes("ask");
  return [
    def.prompt,
    "",
    `Tools: ${tools.length > 0 ? tools.join(", ") : "(none)"}.`,
    ambiguityPrompt(config.ambiguity, ask),
  ].join("\n");
}

/** Resolved agent bundle for a run. */
export interface ResolvedAgent {
  def: AgentDef;
  config: AgentConfig;
  capabilities: string[];
  prompt: string;
}

/**
 * The test contract, branched by issue verification and repo reality. A
 * static guide line cannot branch, so the run injects the exact sentence:
 * direct runs get an unambiguous ban, verified runs get pointed at the skill
 * whose body the harness already inlined. The ban names the repo's test
 * situation outright, so the model never spends calls hunting test files.
 * Only the engineer role writes tests.
 */
export function testPromptLine(
  verification: "direct" | "verified" | undefined,
  hasTests: boolean,
): string | null {
  if (verification === undefined) return null;
  if (verification === "verified") {
    return "This issue is verified: use the verified-testing skill and practice TDD — write the tests with the change. Never run them yourself; the runner executes gate:test after finish.";
  }
  return hasTests
    ? "Do not write tests for this issue — code only. Never run test commands; the runner owns verification."
    : "Do not write tests for this issue — code only. This repo has no test runner, so never hunt for test files or test commands; there is nothing to find.";
}

/** Per-tool capability requirements (null = no capability beyond the base allowlist). */
/** Commands that curate issue files; handlers require the issue:write capability
 * (architect only). `idea:write` is narrower: it may call `issue:create` with
 * kind ideas and nothing else (the question role). */
export const ISSUE_WRITE_COMMANDS: readonly string[] = ["issue:create", "issue:update"];
const TOOL_CAPABILITY: Record<CoreToolName, Capability | null> = {
  map: "code:read",
  inspect: "code:read",
  glob: "code:read",
  grep: "code:read",
  write: "code:write",
  edit: "code:write",
  command: null,
  context: null,
  ask: null, // gated by askEnabled(config)
  skill: null, // read-only skill bodies; exclusions are enforced inside the tool
  runData: "run:read", // read-only past-run access; gated by agent capability
  webFetch: "web:fetch", // read-only web fetch; gated by agent capability
  finish: null, // terminal action
};

/**
 * Resolve a role into a run-ready agent: config, capability matrix,
 * capability-gated tool list, and composed prompt.
 */
export function resolveAgent(
  layout: Layout,
  role: AgentName,
  opts: {
    machineOverrides?: AgentConfigOverrides;
    runOverrides?: Partial<AgentConfig>;
    verification?: "direct" | "verified";
    /** Explicit mode; defaults to the verification value when it names a
     * declared mode, else the role default. The mode selects the prompt
     * file: agents/<role>.<mode>.md wins over agents/<role>.md. */
    mode?: string;
    /** Run-level selection floors (CLI --min-fit/--min-capability/--min-axes).
     * Applied onto the role def so pick() and the TUI preview agree. */
    floors?: {
      minFit?: number;
      minCapability?: number;
      minAxes?: Partial<Record<import("../config.js").CapabilityAxis, number>>;
    };
  } = {},
): ResolvedAgent {
  const modes = roleModes(role);
  const mode =
    opts.mode && modes.includes(opts.mode)
      ? opts.mode
      : opts.verification && modes.includes(opts.verification)
        ? opts.verification
        : roleDefaultMode(role);
  const baseDef = agentDef(layout, role, mode);
  const def = opts.floors
    ? {
        ...baseDef,
        ...(opts.floors.minFit !== undefined ? { minFit: opts.floors.minFit } : {}),
        ...(opts.floors.minCapability !== undefined ? { minCapability: opts.floors.minCapability } : {}),
        ...(opts.floors.minAxes ? { minAxes: { ...(baseDef.minAxes ?? {}), ...opts.floors.minAxes } } : {}),
      }
    : baseDef;
  const config = resolveAgentConfig({
    role,
    machineOverrides: opts.machineOverrides,
    runOverrides: opts.runOverrides,
  });
  const capabilities = capabilitiesFor(role, config);
  const capSet = new Set<string>(capabilities);
  let tools = def.tools.filter((t) => {
    if (t === "ask") return askEnabled(config);
    if (t === "write") return capSet.has("code:write");
    // Tool-guarded curation: issue files are curated via issue:* commands
    // (issue:write, architect only), never raw edit; edit stays code:write.
    if (t === "edit") return capSet.has("code:write");
    const needed = TOOL_CAPABILITY[t];
    if (needed && !capSet.has(needed)) return false;
    return true;
  });
  // Read-only roles never hold mutating file tools regardless of capabilities.
  if (def.readonly) tools = tools.filter((t) => t !== "write" && t !== "edit");
  // The terminal action is harness-owned and must survive old role overrides.
  if (!tools.includes("finish")) tools = [...tools, "finish"];
  // A mode-specific prompt file owns its test contract, so the injected
  // line would only duplicate it — skip it and let the prompt speak once.
  const modeOwnsContract = role === "engineer" && mode !== undefined && hasModePrompt(role, mode);
  // The reference agent builds store bundles, not repo code: no test
  // contract of either flavor applies.
  const testLine =
    role === "reference"
      ? null
      : modeOwnsContract
        ? null
        : role === "engineer"
          ? testPromptLine(opts.verification, hasGate(layout.repoRoot, "test"))
          : hasGate(layout.repoRoot, "test")
            ? null
            : "This repo has no test runner, so never hunt for test files or test commands.";
  const rules = repoRulesPrompt(layout);
  const prompt =
    composePrompt(def, config, tools) +
    (testLine ? `\n${testLine}` : "") +
    (rules ? `\n\n${rules}` : "");
  return { def: { ...def, prompt, tools }, config, capabilities, prompt };
}