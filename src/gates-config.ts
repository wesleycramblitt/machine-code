/**
 * machine_code — gates.toml, the nested repo's gate surface.
 *
 * Lives at `<parent-repo>/.machine_code/gates.toml` (tracked in the nested
 * repo). Every key under `[gates]` defines a `gate:<key>` command whose value
 * is raw shell text, run with `sh -c` from the repo root. `build` and `test`
 * exist as the conventional pair; any other key is a custom gate an issue may
 * list in `acceptance:`.
 *
 * A missing file, missing key, or empty command means "no gate" — the runner
 * skips that gate with a warning instead of failing.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parse } from "smol-toml";

/** Conventional keys; custom gates are any other key in the table. */
export const BUILTIN_GATE_KEYS = ["build", "test"] as const;

export type GatesConfig = Readonly<Record<string, string>>;

/** Gate keys are command names, so they follow the script-name shape. */
export const GATE_KEY_RE = /^[a-z0-9][a-z0-9._-]*$/i;

/** Read gates.toml for a parent repo root. Never throws: bad files degrade to
 * an empty config so the runner skips rather than blocking. */
export function readGatesConfig(repoRoot: string): GatesConfig {
  const path = join(repoRoot, ".machine_code", "gates.toml");
  try {
    if (!existsSync(path)) return {};
    const doc = parse(readFileSync(path, "utf8")) as Record<string, unknown>;
    const table = (doc.gates ?? {}) as Record<string, unknown>;
    const out: Record<string, string> = {};
    for (const [key, value] of Object.entries(table)) {
      if (!GATE_KEY_RE.test(key)) continue;
      if (typeof value !== "string") continue;
      const command = value.trim();
      if (command.length > 0) out[key] = command;
    }
    return out;
  } catch {
    return {};
  }
}

/** Every configured gate key, builtin ones first. */
export function gateKeys(repoRoot: string): string[] {
  const configured = Object.keys(readGatesConfig(repoRoot));
  const builtin = BUILTIN_GATE_KEYS.filter((key) => configured.includes(key));
  const custom = configured.filter((key) => !(BUILTIN_GATE_KEYS as readonly string[]).includes(key)).sort();
  return [...builtin, ...custom];
}

/** One gate's shell text, or undefined when it is absent/empty. */
export function gateCommand(repoRoot: string, key: string): string | undefined {
  return readGatesConfig(repoRoot)[key];
}

/** Whether the repo declares this gate (used when defaulting issue acceptance). */
export function hasGate(repoRoot: string, key: string): boolean {
  return gateCommand(repoRoot, key) !== undefined;
}
