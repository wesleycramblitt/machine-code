/**
 * machine_code — deterministic per-call model selection.
 *
 * Every provider call runs pick(): estimate input as context chars ÷ 4 and
 * output as the agent's fixed expected output; hard-filter; sort eligible
 * candidates by estimated per-call cost ascending (cheapest first), with ties
 * broken by fit descending (free tier sorts by fit descending: all
 * candidates cost zero). No stickiness, no learned estimates.
 * Every pick is logged by the caller.
 *
 * Capability is multi-dimensional. A row carries four axis scores
 * (reasoning, code, agentic, general); `pick` hard-filters on the role-weighted
 * `minFit` (the primary gate), an optional neutral `minCapability` safety floor,
 * and optional per-axis floors. It then uses the same role-weighted axis mix
 * for the fit display, but paid/local selection order is purely cost-based.
 */
import type { CapabilityAxis, MachineConfig, SelectionTier } from "./config.js";
import { agentDef, roleWeights, type AgentDef, type AgentName } from "./agents.js";
import { CAPABILITY_AXES } from "./config.js";
import { estimateCallCost, type AxisScores } from "./catalogue/scoring.js";
import type { CatalogueRow } from "./catalogue/types.js";
import { isFreeModel } from "./catalogue/query.js";
import type { AvailabilityState } from "./availability.js";
import { isProviderDisabled, providerNeedsAuth } from "./availability.js";
import type { Layout } from "./paths.js";
import { isLocalProviderID, loadProviderDefinitions } from "./data.js";

type AxisWeights = Record<CapabilityAxis, number>;

/** Resolve and normalize the axis mix for an agent. Weights come from the
 * agent TOML's [weights] table via roleWeights(). */
export function axisWeights(agent: string, _def: AgentDef): AxisWeights {
  const dataWeights = roleWeights(agent);
  const base: AxisWeights = {
    reasoning: dataWeights.reasoning ?? 0.25,
    code: dataWeights.code ?? 0.25,
    agentic: dataWeights.agentic ?? 0.25,
    general: dataWeights.general ?? 0.25,
  };
  const merged: AxisWeights = { ...base };
  const sum = CAPABILITY_AXES.reduce((total, axis) => total + merged[axis], 0);
  if (!(sum > 0)) return { ...base };
  for (const axis of CAPABILITY_AXES) merged[axis] = merged[axis] / sum;
  return merged;
}

/**
 * Role-weighted axis mix; the "capability" the selector actually trades against
 * cost. Uses a weighted generalized mean with p = -2 so low axis scores are
 * penalized aggressively: a model with one strong axis (e.g. Ling-3.1-Flash:
 * strong reasoning, weak code/general) cannot clear the minFit gate on its
 * strengths alone.
 *
 * S_p = (sum(w_i * x_i^p) / sum(w_i)) ^ (1/p)
 */
export function capabilityFit(scores: AxisScores, weights: AxisWeights): number {
  const p = -1;
  let numerator = 0;
  let activeWeight = 0;
  for (const axis of CAPABILITY_AXES) {
    const w = weights[axis];
    const x = scores[axis];
    if (w > 0 && x > 0) {
      numerator += w * Math.pow(x, p);
      activeWeight += w;
    } else if (w > 0) {
      // A zero measured axis makes the mean zero — unconditional rejection.
      return 0;
    }
  }
  if (!(activeWeight > 0)) return 0;
  const result = Math.pow(numerator / activeWeight, 1 / p);
  return Number.isFinite(result) ? result : 0;
}

export interface PickEstimate {
  inputTokens: number;
  outputTokens: number;
}

export interface CandidateScore {
  key: string;
  fit: number;
  estimatedCost: number;
  /** Provider engine preference (lower = preferred); undefined = lowest. */
  engineRank?: number;
}

export interface RejectedCandidate {
  key: string;
  reason: string;
}

export interface PickResult {
  selected: CatalogueRow;
  estimate: PickEstimate;
  /** All eligible candidates after filtering, before the display cap. */
  eligibleCount: number;
  /** Top candidates after filtering, max 5 (cost order; free tier fit order). */
  candidates: CandidateScore[];
  rejectedCount: number;
  /** Rejection counts by reason, across the whole catalogue. */
  rejectedByReason: Record<string, number>;
  /** First few rejection reasons, for debugging. */
  rejected: RejectedCandidate[];
  /** Selection tier used for this pick. */
  tier?: SelectionTier;
}

export interface PickInput {
  agent: string;
  agentDef: AgentDef;
  machine: MachineConfig;
  catalogue: readonly CatalogueRow[];
  /** Providers with complete credentials. */
  configuredProviders: ReadonlySet<string>;
  /** Estimated current context size in characters. */
  contextChars: number;
  /** Providers with funding for paid rows. */
  fundedProviders?: ReadonlySet<string>;
  /** Debug/test hard filter: restrict to one provider. */
  requireProvider?: string;
  /** Hard filter: pin selection to one catalogue key (or model id suffix). */
  requireModel?: string;
  /**
   * True when the provider runtime can actually instantiate the model.
   * Filters stale catalogue rows before they cost a failed first call.
   */
  hasRuntimeModel?: (providerID: string, id: string) => boolean;
  /** Provider/model availability state (M2). */
  availability?: AvailabilityState;
  /** Selection tier: "paid" filters out local engines; "local" only allows local engines; "free" only allows free rows. */
  tier?: SelectionTier;
}



export function estimateTokens(contextChars: number, expectedOutputTokens: number): PickEstimate {
  return {
    inputTokens: Math.ceil(contextChars / 4),
    outputTokens: expectedOutputTokens,
  };
}



/**
 * Meta routers (OpenRouter "auto"/jev-router and similar) forward to unknown
 * upstream models, so their catalogue scores and capabilities are guesses.
 * They are never selected.
 */
const META_ROUTER_PATTERN = /(?:^|[/_.\-\s])(router|routing|auto-router|aggregator)(?:$|[/_.\-\s])/i;

export function isMetaRouter(row: CatalogueRow): boolean {
  return META_ROUTER_PATTERN.test(`${row.key} ${row.name ?? ""}`);
}

export function providerMultiplier(machine: MachineConfig, providerID: string): number {
  const value = machine.providers?.[providerID]?.costMultiplier;
  if (typeof value === "number" && Number.isFinite(value) && value >= 0) return value;
  const fallback = loadProviderDefinitions()[providerID]?.costMultiplier;
  return typeof fallback === "number" && Number.isFinite(fallback) && fallback >= 0 ? fallback : 1;
}

/** Effective (billed) cost for a call, after provider multipliers. */
export function effectiveCallCost(
  row: CatalogueRow,
  inputTokens: number,
  outputTokens: number,
  machine: MachineConfig,
): number {
  return estimateCallCost(row.pricing, inputTokens, outputTokens) * providerMultiplier(machine, row.providerID);
}



function vetoed(row: CatalogueRow, vetoes: readonly string[]): boolean {
  return vetoes.includes(row.key) || (row.canonicalID !== null && vetoes.includes(row.canonicalID));
}

/** A model pin accepts the full catalogue key ("provider/id"), the bare id, or an id suffix. */
export function matchesModel(row: Pick<CatalogueRow, "key" | "id">, pin: string): boolean {
  return row.key === pin || row.id === pin || row.key.endsWith(`/${pin}`);
}

export interface ModelPin {
  model?: string;
  provider?: string;
}

/**
 * A `--model`/`--provider` pin is a preference, not a suicide pact. When the
 * pinned model fails, drop the pin so the retry falls back to auto-selection
 * instead of filtering the whole catalogue down to the one model that just
 * failed ("no eligible model" with hundreds of rows available).
 */
export function relaxPinForFailure(
  pin: ModelPin,
  failedKey: string,
  providerID: string,
): { pin: ModelPin; dropped: string[] } {
  const dropped: string[] = [];
  let { model, provider } = pin;
  if (model && failedKey && matchesModel({ key: failedKey, id: failedKey }, model)) {
    dropped.push(`model:${model}`);
    model = undefined;
  }
  if (provider && providerID && providerID === provider) {
    dropped.push(`provider:${provider}`);
    provider = undefined;
  }
  return { pin: { model, provider }, dropped };
}

/** A row belongs to a local inference engine (Ollama, vLLM, llama.cpp,
 * SGLang, kTransformers, ComfyUI ...). Local rows are keyless and zero-cost;
 * the local tier is the only tier that selects them. */
function isLocalRow(row: CatalogueRow): boolean {
  return isLocalProviderID(row.providerID);
}

/** True when the requested pin targets a local provider: an explicit local
 * provider id, or a model served only by local providers. A model also
 * served in the cloud does not force the local tier. */
function pinPinsLocal(input: PickInput): boolean {
  if (input.requireProvider) return isLocalProviderID(input.requireProvider);
  if (!input.requireModel) return false;
  const matched = input.catalogue.filter((row) => matchesModel(row, input.requireModel!));
  if (matched.length === 0) return false;
  return matched.every((row) => isLocalProviderID(row.providerID));
}

/** A paid-tier pick that targets a local model runs as local automatically:
 * a `--model ollama/...` or `--provider vllm` request is an intent to use
 * the local engine, not a demand for a cloud row. */
function effectiveTier(input: PickInput): SelectionTier {
  if (input.tier === "paid" && pinPinsLocal(input)) return "local";
  return input.tier ?? "paid";
}

function rejectReason(
  row: CatalogueRow,
  input: PickInput,
  estimate: PickEstimate,
  weights: AxisWeights,
): string | null {
  const def = input.agentDef;
  const tier = effectiveTier(input);
  const isFreeTier = tier === "free";
  const local = isLocalRow(row);
  if (tier === "local" && !local) return "paid-model";
  if (tier === "paid" && local) return "local-model";
  // Free tier selects only zero-price rows on free-supported providers.
  if (isFreeTier && !isFreeModel(row)) return "paid-model";
  if (isFreeTier && loadProviderDefinitions()[row.providerID]?.freeSupported !== true) return "provider-free-unsupported";
  // Free (zero-cost) cloud offers are gated by selection.free_cloud_models_enabled.
  // Off (default): no paid tier may select them — they are unreliable API giveaways,
  // not production models. Local rows are zero-price by nature and are never
  // rejected here; they fail earlier on tier checks when mismatched.
  // Free tier bypasses this gate: it selects only free rows by construction.
  if (
    !isFreeTier &&
    !local &&
    !input.machine.selection.freeCloudModelsEnabled &&
    isFreeModel(row)
  ) return "free-model";
  if (!input.configuredProviders.has(row.providerID)) return "provider-not-configured";
  if (input.requireProvider && row.providerID !== input.requireProvider) return "provider-filtered";
  if (input.requireModel && !matchesModel(row, input.requireModel)) return "model-filtered";
  if (input.hasRuntimeModel && !input.hasRuntimeModel(row.providerID, row.id)) return "not-in-runtime-catalog";
  if (row.pricing.input < 0 || row.pricing.output < 0) return "invalid-pricing";
  // Hard spend ceiling ($ per 1M tokens, machine price_caps or --max-price).
  // Compared against the effective billed rate (after provider multipliers),
  // so subscription discounts count toward the cap. Unset side = no ceiling.
  // Free tier has no spend: skip price caps.
  const caps = input.machine.priceCaps;
  if (!isFreeTier && caps && (caps.input !== undefined || caps.output !== undefined)) {
    const mult = providerMultiplier(input.machine, row.providerID);
    if (caps.input !== undefined && row.pricing.input * mult > caps.input) return "over-price-cap";
    if (caps.output !== undefined && row.pricing.output * mult > caps.output) return "over-price-cap";
  }
  const avail = input.availability;
  if (avail) {
    if (isProviderDisabled(avail, row.providerID)) return "provider-disabled";
    if (providerNeedsAuth(avail, row.providerID)) return "provider-needs-auth";
  }
  if (row.coding === false) return "non-coding-model";
  if (isMetaRouter(row)) return "router-model";
  if (def.toolCall && !row.toolCall) return "no-tool-support";
  // Local tier models are zero-cost and don't need a funded provider.
  // Free tier calls have no spend either.
  if (!isFreeTier && tier !== "local" && input.fundedProviders && !input.fundedProviders.has(row.providerID)) return "unfunded-provider";
  if (def.minFit > 0 && capabilityFit(row.scores, weights) < def.minFit) {
    return "below-min-fit";
  }
  if (def.minCapability > 0 && row.scores.capability < def.minCapability) {
    return "below-min-capability";
  }
  // Per-axis floors skip local only; local models use metadata-based
  // scores in the 3-6 range and would almost always fail the paid-tier floors.
  if (tier !== "local") {
    for (const axis of CAPABILITY_AXES) {
      const floor = def.minAxes?.[axis];
      if (floor !== undefined && floor > 0 && row.scores[axis] < floor) return `below-min-${axis}`;
    }
  }
  if (row.context < def.minContext) return "below-min-context";
  return null;
}



export interface PickFailure {
  error: string;
  rejected: RejectedCandidate[];
  rejectedCount: number;
  rejectedByReason: Record<string, number>;
}

/** Per-row eligibility status for the model picker UI (does not pick). */
export function modelStatus(
  row: CatalogueRow,
  input: PickInput,
): { eligible: true } | { eligible: false; reason: string } {
  const def = input.agentDef;
  const weights = axisWeights(input.agent, def);
  const estimate = estimateTokens(input.contextChars, def.expectedOutputTokens ?? 32);
  const reason = rejectReason(row, input, estimate, weights);
  return reason ? { eligible: false, reason } : { eligible: true };
}

export function pick(input: PickInput): PickResult | PickFailure {
  const def = input.agentDef;
  const weights = axisWeights(input.agent, def);
  const estimate = estimateTokens(input.contextChars, def.expectedOutputTokens ?? 32);
  const vetoes = input.machine.vetoes;
  const rejections = new Map<string, number>();
  const rejected: RejectedCandidate[] = [];
  const candidates: CandidateScore[] = [];

  for (const row of input.catalogue) {
    const reason = vetoed(row, vetoes)
      ? "vetoed"
      : rejectReason(row, input, estimate, weights);
    if (reason) {
      rejections.set(reason, (rejections.get(reason) ?? 0) + 1);
      if (rejected.length < 3) rejected.push({ key: row.key, reason });
      continue;
    }
    const fit = capabilityFit(row.scores, weights);
    const cost = effectiveCallCost(row, estimate.inputTokens, estimate.outputTokens, input.machine);
    const def = loadProviderDefinitions()[row.providerID];
    candidates.push({
      key: row.key,
      fit,
      estimatedCost: cost,
      ...(def?.engineRank !== undefined ? { engineRank: def.engineRank } : {}),
    });
  }

  // Free tier: all candidates cost zero, so sort by fit descending.
  // Paid/local: sort by cost ascending, ties broken by fit descending, then
  // by engine preference (lower engine_rank wins; unset ranks lowest) when
  // several local engines serve the same model at zero cost, then by key.
  const engineOrder = (rank: number | undefined): number =>
    rank === undefined ? Number.MAX_SAFE_INTEGER : rank;
  if (input.tier === "free") {
    candidates.sort((a, b) => {
      if (b.fit !== a.fit) return b.fit - a.fit;
      return a.key.localeCompare(b.key);
    });
  } else {
    candidates.sort((a, b) => {
      if (a.estimatedCost !== b.estimatedCost) return a.estimatedCost - b.estimatedCost;
      if (b.fit !== a.fit) return b.fit - a.fit;
      const er = engineOrder(a.engineRank) - engineOrder(b.engineRank);
      if (er !== 0) return er;
      return a.key.localeCompare(b.key);
    });
  }
  const top = candidates.slice(0, 5);

  if (candidates.length === 0) {
    return {
      error: `no eligible model`,
      rejected,
      rejectedCount: rejections.size,
      rejectedByReason: Object.fromEntries(rejections),
    };
  }

  return {
    selected: input.catalogue.find((row) => row.key === top[0]!.key)!,
    estimate,
    eligibleCount: candidates.length,
    candidates: top,
    rejectedCount: rejections.size,
    rejectedByReason: Object.fromEntries(rejections),
    rejected,
    tier: input.tier,
  };
}

/* ------------------------------------------------------------------ */
/* Single selection context: one builder for every pick site.          */
/*                                                                     */
/* Floors, tier, pins, and the runtime filter used to live in four     */
/* places (TUI preview, models dry-run, run preflight, in-loop        */
/* selector), each assembling PickInput by hand — which is how the TUI */
/* preview and the dry-run enforced --min-fit while runs silently      */
/* used role defaults. Every pick site below must go through this      */
/* builder, so preview and runtime can never disagree again.           */
/* ------------------------------------------------------------------ */

export interface SelectionFloors {
  minFit?: number;
  minCapability?: number;
  minAxes?: Partial<Record<CapabilityAxis, number>>;
}

export interface SelectionPin {
  model?: string;
  provider?: string;
}

export interface SelectionRequest {
  role: AgentName;
  /** Repo layout for resolving the role def; unneeded when def is given. */
  layout?: Layout;
  machine: MachineConfig;
  /** Pre-resolved def (loop passes its agent to preserve prompt/tools). */
  def?: AgentDef;
  floors?: SelectionFloors;
  tier?: SelectionTier;
  pin?: SelectionPin;
  hasRuntimeModel?: (providerID: string, id: string) => boolean;
}

export interface SelectionContext {
  /** Role def with floors applied. */
  def: AgentDef;
  floors: SelectionFloors;
  tier?: SelectionTier;
  requireModel?: string;
  requireProvider?: string;
  hasRuntimeModel?: (providerID: string, id: string) => boolean;
}

export function resolveSelectionContext(request: SelectionRequest): SelectionContext {
  const base = request.def ?? (request.layout ? agentDef(request.layout, request.role) : undefined);
  if (!base) throw new Error("resolveSelectionContext needs def or layout");
  const floors = request.floors ?? {};
  const def =
    floors.minFit !== undefined || floors.minCapability !== undefined || floors.minAxes
      ? {
          ...base,
          ...(floors.minFit !== undefined ? { minFit: floors.minFit } : {}),
          ...(floors.minCapability !== undefined ? { minCapability: floors.minCapability } : {}),
          ...(floors.minAxes ? { minAxes: { ...(base.minAxes ?? {}), ...floors.minAxes } } : {}),
        }
      : base;
  return {
    def,
    floors,
    ...(request.tier ? { tier: request.tier } : {}),
    ...(request.pin?.model ? { requireModel: request.pin.model } : {}),
    ...(request.pin?.provider ? { requireProvider: request.pin.provider } : {}),
    ...(request.hasRuntimeModel ? { hasRuntimeModel: request.hasRuntimeModel } : {}),
  };
}

export interface SelectionParts {
  agent: string;
  machine: MachineConfig;
  catalogue: readonly CatalogueRow[];
  configuredProviders: ReadonlySet<string>;
  availability?: AvailabilityState;
  fundedProviders?: ReadonlySet<string>;
  contextChars: number;
}

export function toPickInput(ctx: SelectionContext, parts: SelectionParts): PickInput {
  return {
    agent: parts.agent,
    agentDef: ctx.def,
    machine: parts.machine,
    catalogue: parts.catalogue,
    configuredProviders: parts.configuredProviders,
    ...(parts.availability ? { availability: parts.availability } : {}),
    ...(parts.fundedProviders ? { fundedProviders: parts.fundedProviders } : {}),
    contextChars: parts.contextChars,
    ...(ctx.requireModel ? { requireModel: ctx.requireModel } : {}),
    ...(ctx.requireProvider ? { requireProvider: ctx.requireProvider } : {}),
    ...(ctx.tier ? { tier: ctx.tier } : {}),
    ...(ctx.hasRuntimeModel ? { hasRuntimeModel: ctx.hasRuntimeModel } : {}),
  };
}

export function pickWithContext(
  ctx: SelectionContext,
  parts: SelectionParts,
): PickResult | PickFailure {
  return pick(toPickInput(ctx, parts));
}

/** Rejection reasons that mean the pin itself can never work (vs transient states like floors or funding). */
const HARD_PIN_REASONS = new Set([
  "model-filtered",
  "provider-filtered",
  "local-model",
  "paid-model",
  "provider-free-unsupported",
  "free-model",
  "vetoed",
  "provider-not-configured",
  "not-in-runtime-catalog",
]);

/**
 * Is a pin viable, or dead on arrival? Scopes the catalogue to the pin and
 * picks: a pin whose rows all fail on hard scoping reasons should fail
 * loudly instead of relaxing into an auto-pick the user never asked for.
 * Pins failing on transient/policy reasons (floors, funding)
 * return ok:true so the caller keeps the relax-and-fallback path.
 */
export function pinViability(
  ctx: SelectionContext,
  parts: SelectionParts,
): { ok: true } | { ok: false; reasons: string[]; hint: string } {
  if (!ctx.requireModel && !ctx.requireProvider) return { ok: true };
  const pinRows = parts.catalogue.filter(
    (row) =>
      (!ctx.requireModel || matchesModel(row, ctx.requireModel)) &&
      (!ctx.requireProvider || row.providerID === ctx.requireProvider),
  );
  if (pinRows.length === 0) {
    return {
      ok: false,
      reasons: ["no-match"],
      hint: "no catalogue row matches the pin; check the key with: machine_code models --all",
    };
  }
  const trial = pick(toPickInput(ctx, { ...parts, catalogue: pinRows }));
  if (!("error" in trial)) return { ok: true };
  const reasons = Object.keys(trial.rejectedByReason);
  if (reasons.length === 0 || !reasons.every((reason) => HARD_PIN_REASONS.has(reason))) {
    return { ok: true };
  }
  const hints = [
    reasons.includes("local-model") ? "local models need --tier local" : "",
    reasons.includes("paid-model") ? "free tier selects only zero-price rows" : "",
    reasons.includes("provider-free-unsupported") ? "provider has no free tier support" : "",
    reasons.includes("free-model") ? "free cloud offers need selection.free_cloud_models_enabled = true" : "",
    reasons.includes("vetoed") ? "model is vetoed (machine curation.toml)" : "",
    reasons.includes("provider-not-configured") ? "provider is not configured" : "",
    reasons.includes("not-in-runtime-catalog") ? "catalogue is stale; run: machine_code catalogue refresh" : "",
  ].filter(Boolean);
  return { ok: false, reasons, hint: hints.join("; ") || reasons.join(", ") };
}