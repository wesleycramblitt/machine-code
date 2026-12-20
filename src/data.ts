/**
 * machine_code — shipped data files with machine overrides.
 *
 * Base data lives in <package>/data. A user can override a file by placing the
 * same relative path under ~/.machine_code/data/, or add per-role/per-provider
 * files under the corresponding folder. Generated state (catalogue,
 * availability, spend) stays outside this directory.
 */
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "smol-toml";

export function packageDataDir(): string {
  return fileURLToPath(new URL("../data/", import.meta.url));
}

export function machineDataDir(): string {
  const home = process.env.MACHINE_CODE_HOME ?? join(homedir(), ".machine_code");
  return join(home, "data");
}

/** Machine override wins over the shipped file when present. */
export function dataPath(name: string): string {
  const machine = join(machineDataDir(), name);
  if (existsSync(machine)) return machine;
  return join(packageDataDir(), name);
}

export function readTomlFile<T>(file: string): T {
  const raw = parse(readFileSync(file, "utf8")) as unknown;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error(`${file} must contain a TOML table`);
  }
  return raw as T;
}

export function loadTomlData<T>(name: string): T {
  return readTomlFile<T>(dataPath(name));
}

/** Sorted .toml files directly under a data folder; missing folder = empty. */
export function listTomlFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".toml"))
    .map((entry) => join(dir, entry.name))
    .sort();
}

export function shippedDataDir(name: string): string {
  return join(packageDataDir(), name);
}

export function machineDataSubdir(name: string): string {
  return join(machineDataDir(), name);
}

export function loadTextData(name: string): string | null {
  const file = dataPath(name);
  return existsSync(file) ? readFileSync(file, "utf8") : null;
}

/* ------------------------------------------------------------- providers */

export interface ProviderBilling {
  kind: string;
  monthlyUsd?: number;
  includedUsd?: number;
  fallback?: string;
}

export interface ProviderDefinition {
  name?: string;
  envKeys: string[];
  discovery?: "pi-ai" | "openai-compatible" | "ollama";
  baseUrl?: string;
  /** Keyless local provider (for example Ollama on localhost). */
  keyless?: boolean;
  /** Excluded from the runtime provider collection even when a key is present. */
  disabled?: boolean;
  /** Paid rows usable without a machine override. */
  funded?: boolean;
  /** Whether this provider supports free-mode calls through this setup (default false). */
  freeSupported?: boolean;
  /** Billing/access modes: usage, subscription, free. */
  modes?: string[];
  /** Local inference engine preference. Lower wins when several local
   * engines serve the same model and all cost zero; unset = lowest
   * preference. Pure ordering hint — compatibility is discovered live. */
  engineRank?: number;
  /** Context window / max output used for live models whose /models listing
   * omits those numbers (typical of local OpenAI-compatible engines). Without
   * a fallback such rows fail hasListingMetadata and never enter the
   * catalogue, so only Ollama (which reports context via /api/show) shows up. */
  defaultContext?: number;
  defaultMaxTokens?: number;
  billing?: ProviderBilling;
  /** Treat every row from this provider as free (zero pricing + free flag).
   * Machine-local escape hatch for accounts that only ever use a provider's
   * free tier (e.g. quota access with no funds): list prices are fiction
   * there, so selection and cost math use zero instead. */
  assumeFree?: boolean;
  /** Default effective-cost multiplier (machine config overrides). */
  costMultiplier?: number;
  /** Verify membership against the provider's live /models listing and prune
   * rows that vanished upstream. New live ids are reported, never guessed
   * into rows (no metadata to build from). Requires baseUrl. */
  liveListings?: boolean;
}

interface RawProvider {
  id?: unknown;
  name?: unknown;
  env_keys?: unknown;
  discovery?: unknown;
  base_url?: unknown;
  keyless?: unknown;
  disabled?: unknown;
  funded?: unknown;
  free_supported?: unknown;
  modes?: unknown;
  engine_rank?: unknown;
  default_context?: unknown;
  default_max_tokens?: unknown;
  cost_multiplier?: unknown;
  live_listings?: unknown;
  assume_free?: unknown;
  billing?: unknown;
}

let providerCache: Record<string, ProviderDefinition> | null = null;

function providerDefinition(value: RawProvider): ProviderDefinition {
  const envKeys = Array.isArray(value.env_keys)
    ? value.env_keys.filter((v): v is string => typeof v === "string")
    : [];
  const billingRaw = (value.billing ?? {}) as Record<string, unknown>;
  const monthlyUsd = Number(billingRaw.monthly_usd);
  const includedUsd = Number(billingRaw.included_usd);
  return {
    ...(typeof value.name === "string" ? { name: value.name } : {}),
    envKeys,
    ...(value.discovery === "openai-compatible"
      ? { discovery: "openai-compatible" as const }
      : value.discovery === "ollama"
        ? { discovery: "ollama" as const }
        : {}),
    ...(typeof value.base_url === "string" ? { baseUrl: value.base_url } : {}),
    ...(typeof value.keyless === "boolean" ? { keyless: value.keyless } : {}),
    ...(typeof value.disabled === "boolean" ? { disabled: value.disabled } : {}),
    ...(value.assume_free === true ? { assumeFree: true as const } : {}),
    ...(value.live_listings === true ? { liveListings: true as const } : {}),
    ...(typeof value.funded === "boolean" ? { funded: value.funded } : {}),
    ...(typeof value.free_supported === "boolean" ? { freeSupported: value.free_supported } : {}),
    ...(Array.isArray(value.modes)
      ? { modes: value.modes.filter((v): v is string => typeof v === "string") }
      : {}),
    ...(typeof value.engine_rank === "number" && value.engine_rank >= 0
      ? { engineRank: value.engine_rank }
      : {}),
    ...(typeof value.default_context === "number" && value.default_context > 0
      ? { defaultContext: value.default_context }
      : {}),
    ...(typeof value.default_max_tokens === "number" && value.default_max_tokens > 0
      ? { defaultMaxTokens: value.default_max_tokens }
      : {}),
    ...(typeof value.cost_multiplier === "number" && value.cost_multiplier >= 0
      ? { costMultiplier: value.cost_multiplier }
      : {}),
    ...(typeof billingRaw.kind === "string"
      ? {
          billing: {
            kind: billingRaw.kind,
            ...(Number.isFinite(monthlyUsd) ? { monthlyUsd } : {}),
            ...(Number.isFinite(includedUsd) ? { includedUsd } : {}),
            ...(typeof billingRaw.fallback === "string" ? { fallback: billingRaw.fallback } : {}),
          },
        }
      : {}),
  };
}

/** Load one provider file. File name is the id unless the file sets `id`. */
function loadProviderFile(file: string): [string, ProviderDefinition] {
  const raw = readTomlFile<RawProvider>(file);
  const id = typeof raw.id === "string" && raw.id ? raw.id : basename(file, ".toml");
  return [id, providerDefinition(raw)];
}

/** Legacy single-table providers.toml; used only if no provider folder exists. */
function loadProviderLegacy(file: string): Record<string, ProviderDefinition> {
  if (!existsSync(file)) return {};
  const raw = readTomlFile<{ providers?: Record<string, RawProvider> }>(file);
  return Object.fromEntries(
    Object.entries(raw.providers ?? {}).map(([id, value]) => [id, providerDefinition(value)]),
  );
}

/** True when a provider definition is a local inference engine (Ollama,
 * vLLM, llama.cpp, SGLang, kTransformers, ComfyUI ...). Local providers are
 * keyless, zero-cost, and the local tier is the only tier that selects them. */
export function isLocalProvider(def: ProviderDefinition | undefined): boolean {
  return def?.modes?.includes("local") === true;
}

/** True when a provider id resolves to a local inference engine. */
export function isLocalProviderID(id: string): boolean {
  return isLocalProvider(loadProviderDefinitions()[id]);
}

export function loadProviderDefinitions(): Record<string, ProviderDefinition> {
  if (providerCache) return providerCache;
  const defs: Record<string, ProviderDefinition> = {};
  const shippedDir = shippedDataDir("providers");
  const shippedFiles = listTomlFiles(shippedDir);
  if (shippedFiles.length > 0) {
    for (const file of shippedFiles) {
      const [id, def] = loadProviderFile(file);
      defs[id] = def;
    }
  } else {
    Object.assign(defs, loadProviderLegacy(join(packageDataDir(), "providers.toml")));
  }

  // Machine overrides are per-provider files; a legacy machine providers.toml
  // still wins for compatibility.
  for (const file of listTomlFiles(machineDataSubdir("providers"))) {
    const [id, def] = loadProviderFile(file);
    defs[id] = def;
  }
  Object.assign(defs, loadProviderLegacy(join(machineDataDir(), "providers.toml")));

  providerCache = defs;
  return defs;
}
/** Providers with funding for paid rows (machine config overrides data). */
export function fundedProviderIds(provided: Record<string, { funded?: boolean }>): Set<string> {
  const defs = loadProviderDefinitions();
  const set = new Set<string>();
  for (const [id, def] of Object.entries(defs)) {
    const funded = provided[id]?.funded ?? def.funded ?? false;
    if (funded) set.add(id);
  }
  for (const [id, value] of Object.entries(provided)) {
    if (value.funded === true) set.add(id);
  }
  return set;
}
