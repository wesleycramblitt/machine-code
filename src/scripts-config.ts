/**
 * machine_code — allowed_scripts.toml, the script trust surface.
 *
 * Lives at `<repo>/.machine_code/allowed_scripts.toml` (tracked in the nested
 * repo). An entry means "Trust": the runner may execute it without asking.
 * Scripts that are not listed are blocked by default; a run may allow one for
 * its own duration (the composer's "Allow once"), never persist it.
 *
 * Two entry shapes:
 *   [[script]] path = "scripts/sync.sh"     # name derives from the filename
 *   [[script]] name = "quick-build"         # inline command requires a name
 *              command = "make -j4"
 *
 * Paths may be absolute, `~`, `$VAR`, or repo-relative — the same syntax the
 * mounts file accepts, because scripts often live in a sibling checkout.
 */
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, extname, isAbsolute, join, resolve } from "node:path";
import { parse } from "smol-toml";

const NAME_RE = /^[a-z0-9][a-z0-9._-]*$/i;

export interface AllowedScript {
  name: string;
  /** Repo-relative or external path, when the entry names a file. */
  path?: string;
  /** Inline shell text, run with `sh -c`. */
  command?: string;
  /** Declared argv shape (e.g. `<target> [--voice <name>]`), shown by
   * `command describe` so agents need no source read to call it correctly. */
  usage?: string;
}

export interface ScriptsConfig {
  entries: AllowedScript[];
  warnings: string[];
}

/** Expand `~`, `$VAR` and `${VAR}`; unresolved variables are left as written. */
export function expandPath(input: string): string {
  let out = input;
  let guard = 0;
  while (guard++ < 8) {
    const before = out;
    out = out.replace(/^\$(\w+)|\$\{(\w+)\}|^~/g, (match, bare: string, braced: string) => {
      if (match === "~") return homedir();
      const name = bare ?? braced;
      return process.env[name] ?? match;
    });
    if (out === before) break;
  }
  return out;
}

/** Resolve a config path against the repo root (absolute and `~` respected). */
export function resolveScriptPath(repoRoot: string, path: string): string {
  const expanded = expandPath(path);
  return isAbsolute(expanded) ? expanded : join(repoRoot, expanded);
}

function deriveName(path: string): string | null {
  const base = basename(path);
  const stem = base.slice(0, base.length - extname(base).length);
  return NAME_RE.test(stem) ? stem : null;
}

/**
 * Read the trust list. Never throws: a malformed file yields no trusted
 * scripts plus a warning, so every script stays blocked rather than the
 * loader taking a run down.
 */
export function readScriptsConfig(repoRoot: string): ScriptsConfig {
  const path = join(repoRoot, ".machine_code", "allowed_scripts.toml");
  const entries: AllowedScript[] = [];
  const warnings: string[] = [];
  let doc: Record<string, unknown>;
  try {
    if (!existsSync(path)) return { entries, warnings };
    doc = parse(readFileSync(path, "utf8")) as Record<string, unknown>;
  } catch (error) {
    return { entries, warnings: [`allowed_scripts.toml unreadable: ${(error as Error).message}`] };
  }
  const raw = doc.script;
  if (!Array.isArray(raw)) return { entries, warnings };
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const entry = item as Record<string, unknown>;
    const rawPath = typeof entry.path === "string" ? entry.path.trim() : "";
    const rawCommand = typeof entry.command === "string" ? entry.command.trim() : "";
    const explicit = typeof entry.name === "string" ? entry.name.trim() : "";
    const rawUsage = typeof entry.usage === "string" ? entry.usage.trim() : "";
    if (rawPath && rawCommand) {
      warnings.push(`allowed_scripts.toml: an entry has both path and command; skipping`);
      continue;
    }
    if (!rawPath && !rawCommand) continue;
    if (rawCommand && !explicit) {
      warnings.push("allowed_scripts.toml: an inline command needs a name; skipping");
      continue;
    }
    const name = explicit || (rawPath ? deriveName(rawPath) ?? "" : "");
    if (!name || !NAME_RE.test(name)) {
      warnings.push(`allowed_scripts.toml: invalid script name ${JSON.stringify(name || explicit)}; skipping`);
      continue;
    }
    const usage = rawUsage ? { usage: rawUsage } : {};
    entries.push(rawCommand ? { name, command: rawCommand, ...usage } : { name, path: rawPath, ...usage });
  }
  return { entries, warnings };
}

/** Names trusted in this repo. */
export function trustedScriptNames(repoRoot: string): Set<string> {
  return new Set(readScriptsConfig(repoRoot).entries.map((entry) => entry.name));
}

/** Real path when it exists, else the resolved absolute path (a read of a
 * missing script should say "file not found", not lose the entry). */
function canonical(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

/** One trusted script resolved for reading: inline command text, or the
 * absolute file the entry names (it may live outside the repo). */
export interface TrustedScriptSource {
  name: string;
  command?: string;
  abs?: string;
}

/**
 * Resolve a trusted script by name for a read. Trust comes from the repo's
 * allowed_scripts.toml, so an agent may read exactly the scripts the runner
 * may already execute — including ones outside the repo and outside every
 * mount. Null when the name is not trusted.
 */
export function trustedScriptSource(repoRoot: string, name: string): TrustedScriptSource | null {
  const entry = readScriptsConfig(repoRoot).entries.find((item) => item.name === name);
  if (!entry) return null;
  if (entry.command !== undefined) return { name: entry.name, command: entry.command };
  if (!entry.path) return null;
  return { name: entry.name, abs: canonical(resolveScriptPath(repoRoot, entry.path)) };
}

/** Absolute paths of every trusted file-backed script, canonicalized. */
export function trustedScriptPaths(repoRoot: string): string[] {
  const out: string[] = [];
  for (const entry of readScriptsConfig(repoRoot).entries) {
    if (!entry.path) continue;
    const abs = canonical(resolveScriptPath(repoRoot, entry.path));
    if (!out.includes(abs)) out.push(abs);
  }
  return out;
}
