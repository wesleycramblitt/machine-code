/**
 * Load local .env files without overriding variables already exported by the
 * shell.
 *
 * Values are also kept in per-scope layers. Config that belongs to a machine
 * (`~/.machine_code/mounts.toml`) must read machine values, not whichever
 * repo `.env` happened to be loaded first; config that belongs to a repo
 * reads repo values and falls back to the machine layer. Shell exports always
 * win in both scopes.
 */
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { parseEnv } from "node:util";

export type EnvScope = "repo" | "machine";

/** First value seen in the repo chain wins, matching the old load order. */
const repoLayer = new Map<string, string>();
/** `~/.machine_code/.env` (or MACHINE_CODE_HOME/.env). */
const machineLayer = new Map<string, string>();
/** Values this module wrote into process.env, so a shell export (or a later
 * change) can be told apart from a value that came from a `.env` file. */
const applied = new Map<string, string>();

export function machineHome(): string {
  return process.env.MACHINE_CODE_HOME ?? join(homedir(), ".machine_code");
}

export function loadEnvFiles(start: string = process.cwd()): string[] {
  const loaded: string[] = [];
  const seen = new Set<string>();

  const apply = (file: string, scope: EnvScope): void => {
    if (seen.has(file)) return;
    seen.add(file);
    if (!existsSync(file)) return;
    let values: Record<string, string | undefined>;
    try {
      values = parseEnv(readFileSync(file, "utf8"));
    } catch {
      // A malformed .env should not prevent the CLI from starting. Providers
      // remain unconfigured and the normal status output explains what is set.
      return;
    }
    const layer = scope === "machine" ? machineLayer : repoLayer;
    for (const [name, value] of Object.entries(values)) {
      if (value === undefined) continue;
      if (!layer.has(name)) layer.set(name, value);
      // Never overwrite a shell export; record what we set so lookups can
      // distinguish a shell value from a file value.
      if (process.env[name] === undefined) {
        process.env[name] = value;
        applied.set(name, value);
      }
    }
    loaded.push(file);
  };

  // Walk from the working directory to the filesystem root, then check the
  // machine home (or its override).
  let dir = resolve(start);
  while (true) {
    apply(join(dir, ".env"), "repo");
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  apply(join(machineHome(), ".env"), "machine");
  return loaded;
}

/**
 * Resolve a config variable in a scope. A repo scope sees the repo `.env`
 * chain first and the machine file as a fallback; machine scope sees only the
 * machine file. A shell export, or any value changed after loading, wins.
 */
export function envValue(name: string, scope: EnvScope): string | undefined {
  const current = process.env[name];
  const ours = applied.get(name);
  if (current !== undefined && current !== ours) return current;
  if (scope === "repo") {
    const repo = repoLayer.get(name);
    if (repo !== undefined) return repo;
  }
  return machineLayer.get(name) ?? current;
}

/**
 * Repo `.env` values for a run tree without mutating process.env. The run
 * tree's copy wins over the main checkout's fallback; shell exports win over
 * file values. Used by gate commands so they receive repo config without
 * forwarding unrelated process secrets.
 */
export function repoDotEnv(root: string, repoRoot: string = root): Record<string, string> {
  const out: Record<string, string> = {};
  const files: string[] = [];
  for (const dir of [root, repoRoot]) {
    const file = resolve(join(dir, ".env"));
    if (!files.includes(file)) files.push(file);
  }
  for (const file of files) {
    if (!existsSync(file)) continue;
    let values: Record<string, string | undefined>;
    try {
      values = parseEnv(readFileSync(file, "utf8"));
    } catch {
      // Malformed .env: ignore it and let the gate run without those vars.
      continue;
    }
    for (const [name, value] of Object.entries(values)) {
      if (value === undefined || name in out) continue;
      const current = process.env[name];
      const ours = applied.get(name);
      out[name] = current !== undefined && current !== ours ? current : value;
    }
  }
  return out;
}
