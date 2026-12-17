/**
 * machine_code — gates.toml, the nested repo's gate surface.
 *
 * Lives at `<parent-repo>/.machine_code/gates.toml` (tracked in the nested
 * repo). Each value is raw shell text run with `sh -c` from the parent repo
 * root. This replaces Makefile gates entirely: no Makefile is consulted.
 * A missing file, missing key, or empty command means "no gate" — the runner
 * skips that gate with a warning instead of failing.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parse } from "smol-toml";

export type GateKey = "build" | "test";

export interface GatesConfig {
  build?: string;
  test?: string;
}

/** Read gates.toml for a parent repo root. Never throws: bad files degrade to
 * an empty config so the runner skips rather than blocking. */
export function readGatesConfig(repoRoot: string): GatesConfig {
  const path = join(repoRoot, ".machine_code", "gates.toml");
  try {
    if (!existsSync(path)) return {};
    const doc = parse(readFileSync(path, "utf8")) as Record<string, unknown>;
    const table = (doc.gates ?? {}) as Record<string, unknown>;
    const out: GatesConfig = {};
    for (const key of ["build", "test"] as const) {
      const value = table[key];
      if (typeof value === "string" && value.trim().length > 0) out[key] = value.trim();
    }
    return out;
  } catch {
    return {};
  }
}

/** One gate's shell text, or undefined when it is absent/empty. */
export function gateCommand(repoRoot: string, key: GateKey): string | undefined {
  return readGatesConfig(repoRoot)[key];
}

/** Whether the repo declares this gate (used when defaulting issue acceptance). */
export function hasGate(repoRoot: string, key: GateKey): boolean {
  return gateCommand(repoRoot, key) !== undefined;
}
