/**
 * machine_code — external mounts (read-only paths outside the repo).
 *
 * A mount is a name, a source path, and an optional one-line description.
 * Mounts are declared in TOML so the repo file is tracked and a `git pull` is
 * enough on another machine:
 *
 *   <repo>/.machine_code/mounts.toml   tracked in the nested repo, repo defaults
 *   ~/.machine_code/mounts.toml        machine-local overrides and extras
 *
 * Both files use the same schema:
 *
 *   [[mount]]
 *   name = "platform"
 *   source = "../platform"        # relative to the repo root for repo config
 *   description = "one line"
 *
 * `source` may be absolute, relative to the repo root (repo file only), or use
 * `~`, `$NAME`, `${NAME}`. Repo config reads repo `.env` values and falls back
 * to the machine layer; machine config reads only the machine `.env`. Shell
 * exports win in both.
 *
 * Precedence is legacy `external/` descriptors < repo `mounts.toml` < machine
 * `mounts.toml`. A mount whose source is missing, unreadable, or depends on
 * an unset variable is skipped with a short warning.
 *
 * Repo-relative sources are the portable form: the workbench and its sibling
 * repos keep the same relative layout on every clone. Legacy `external/` is
 * still read (deprecated) so repos can migrate at their own pace.
 *
 * Mounted bodies are readonly, never repository files, so the context
 * assembler inlines them rather than referencing the symbol map. A file source
 * mounts one file; a directory source mounts the whole tree. A directory mount
 * that carries `.machine_code/` may also receive remotely authored issues; the
 * mount itself is readonly either way.
 */
import { existsSync, readFileSync, readdirSync, realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import { homedir } from "node:os";
import { parse as parseToml } from "smol-toml";
import { envValue, loadEnvFiles, machineHome, type EnvScope } from "../env.js";

export interface ExternalMount {
  /** Mount name, from the config `name` key (legacy: the file name). */
  name: string;
  /** One line the agent can read (optional). */
  description?: string;
  /** Absolute resolved path to the mount target (must exist at run time). */
  source: string;
  /** True when source is a directory (folder or git repo) rather than a file. */
  isFolder?: boolean;
  /**
   * For git-repo sources: the repo root. If the directory has a `.git`
   * directory at its top, `gitRoot` is set to the source path.
   */
  gitRoot?: string;
  /** The remote URL of the git repo, when one can be read. */
  remoteUrl?: string;
  /** True when the directory mount has a `.machine_code/` tree; this enables
   * remote issue authoring, not the readonly mount itself. */
  machineCodePresent?: boolean;
  /** Which declaration won for this name. */
  origin?: "legacy" | "repo" | "machine";
}

export interface ExternalScanResult {
  mounts: ExternalMount[];
  /** One warning per skipped/malformed entry. */
  warnings: string[];
}

interface RawMount {
  name: string;
  source: string;
  description?: string;
}

const NAME_RE = /^[A-Za-z0-9-]+$/;
/** Mounts live in the nested repo, so they travel with the project's config
 * rather than the parent repo. The old repo-root file is still read once so a
 * half-migrated repo keeps working. */
const REPO_CONFIG = join(".machine_code", "mounts.toml");
const LEGACY_REPO_CONFIG = "mounts.toml";
const REPO_CONFIG_LABEL = ".machine_code/mounts.toml";
const MACHINE_CONFIG_LABEL = "machine mounts.toml";

/** Deprecated descriptor directory, kept only so existing repos keep working. */
export const EXTERNAL_DIR = "external";

/**
 * Find the git dir for a repo root. A normal repo has `<root>/.git/`; a
 * worktree has `<root>/.git` as a file pointing at the real dir. Returns the
 * path to the git config, or undefined when not a git repo.
 */
function gitConfigPath(root: string): string | undefined {
  const dotGit = join(root, ".git");
  try {
    if (statSync(dotGit).isDirectory()) return join(dotGit, "config");
    if (statSync(dotGit).isFile()) {
      const link = readFileSync(dotGit, "utf8").trim();
      const m = /^gitdir:\s*(.+)$/.exec(link);
      const target = m?.[1];
      return target ? join(dirname(dotGit), target, "config") : undefined;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

/** Read the `url` of the first `[remote "..."]` section in a git config file. */
function readRemoteUrl(configPath: string | undefined): string | undefined {
  if (!configPath || !existsSync(configPath)) return undefined;
  try {
    let currentRemote: string | undefined;
    for (const raw of readFileSync(configPath, "utf8").split("\n")) {
      const line = raw.trim();
      if (!line) continue;
      const section = /^\[remote\s+"([^"]+)"\]$/.exec(line);
      if (section) {
        currentRemote = section[1];
        continue;
      }
      if (currentRemote) {
        const url = /^url\s*=\s*(.+)$/.exec(line);
        if (url && url[1]) return url[1].trim();
      }
    }
  } catch {
    /* unreadable git config -> no remote URL */
  }
  return undefined;
}

/** `source: <path>` line in a legacy descriptor. */
function parseLine(content: string, key: "source" | "name" | "description"): string | undefined {
  const prefix = `${key}:`;
  for (const raw of content.split("\n")) {
    const line = raw.trim();
    if (line.startsWith(prefix)) {
      const value = line.slice(prefix.length).trim();
      if (value.length > 0) return value;
    }
  }
  return undefined;
}

function cleanScalar(raw: string): string {
  let out = raw.trim();
  if (
    (out.startsWith('"') && out.endsWith('"') && out.length >= 2) ||
    (out.startsWith("'") && out.endsWith("'") && out.length >= 2)
  ) {
    out = out.slice(1, -1).trim();
  }
  // A ` # comment` is YAML-style inline documentation; a # in a path is
  // normally not preceded by whitespace.
  const comment = out.indexOf(" #");
  if (comment >= 0) out = out.slice(0, comment).trim();
  return out;
}

/** Invisible characters that survive copy/paste and break prefix tests:
 * format controls (BOM, zero-width, bidi marks/isolates), controls, and
 * variation selectors. */
const INVISIBLE_CHARS = /[\p{Cf}\p{Cc}\uFE00-\uFE0F\u{E0100}-\u{E01EF}]/gu;
/** Slash characters that render as `/` but are not U+002F. */
const SLASH_LOOKALIKES = /[\uFF0F\u2215\u2044\u29F8]/g;

function homeDir(): string | undefined {
  const env = process.env.HOME ?? process.env.USERPROFILE;
  if (env) return env;
  try {
    return homedir();
  } catch {
    return undefined;
  }
}

const VAR_REF = /\$(?:\{([A-Za-z_][A-Za-z0-9_]*)\}|([A-Za-z_][A-Za-z0-9_]*))/g;

/**
 * Expand a leading `~` and `$NAME` / `${NAME}` references. Expansion is
 * iterative because the two forms feed each other: a variable value can hold
 * a `~` (shell exports and `.env` values are not tilde-expanded when they are
 * assigned) and a variable value can hold another `$NAME`. Returns a
 * `{ missing }` result when a referenced variable (or HOME for `~`) is unset,
 * so the caller can skip the mount instead of resolving the wrong path.
 */
function expandSource(
  raw: string,
  lookup: (name: string) => string | undefined,
): { expanded: string } | { missing: string } {
  let out = cleanScalar(raw);
  for (let pass = 0; pass < 8; pass += 1) {
    const before = out;
    out = out.replace(INVISIBLE_CHARS, "");
    out = out.replace(SLASH_LOOKALIKES, "/");
    // Home shorthand. `~` is not the only tilde a keyboard or a document can
    // produce: macOS Option-N yields U+02DC, and U+223C/U+2053/U+FF5E/U+301C
    // all render like `~`. Rather than enumerate them, treat any single
    // leading character that cannot begin a path or a variable, followed by
    // an optional space and a slash, as the home shorthand.
    out = out.replace(/^([^\p{L}\p{N}._/$\\])[\s]*\//u, "~/");
    if (out === "~" || out.startsWith("~/")) {
      const home = homeDir();
      if (!home) return { missing: "HOME" };
      out = home + out.slice(1);
    }
    let missing: string | undefined;
    out = out.replace(VAR_REF, (match, braced, plain) => {
      const name = (braced ?? plain) as string;
      const value = lookup(name);
      if (value === undefined) {
        missing = name;
        return match;
      }
      return value;
    });
    if (missing) return { missing };
    if (out === before) break;
  }
  return { expanded: out };
}

/** Read `[[mount]]` entries from a TOML config file. */
function readTomlMounts(file: string, label: string, warnings: string[]): RawMount[] {
  if (!existsSync(file)) return [];
  let parsed: unknown;
  try {
    parsed = parseToml(readFileSync(file, "utf8"));
  } catch {
    warnings.push(`${label}: invalid TOML`);
    return [];
  }
  const table = (parsed as { mount?: unknown } | null)?.mount;
  if (table === undefined) return [];
  if (!Array.isArray(table)) {
    warnings.push(`${label}: mount must be an array of tables`);
    return [];
  }
  const entries: RawMount[] = [];
  for (const item of table) {
    if (item === null || typeof item !== "object") {
      warnings.push(`${label}: invalid mount entry`);
      continue;
    }
    const record = item as Record<string, unknown>;
    const name = typeof record.name === "string" ? record.name.trim() : "";
    const source = typeof record.source === "string" ? record.source : "";
    const description = typeof record.description === "string" ? record.description.trim() : "";
    if (!name) {
      warnings.push(`${label}: mount missing name`);
      continue;
    }
    if (!NAME_RE.test(name)) {
      warnings.push(`${label}: bad mount name (${name})`);
      continue;
    }
    if (!source.trim()) {
      warnings.push(`${label}: ${name}: missing source`);
      continue;
    }
    entries.push({ name, source, ...(description ? { description } : {}) });
  }
  return entries;
}

/** Read the deprecated `external/*.md` descriptors. */
function readLegacyMounts(repoRoot: string, warnings: string[]): RawMount[] {
  const dir = join(repoRoot, EXTERNAL_DIR);
  let entries: string[];
  try {
    if (!existsSync(dir) || !statSync(dir).isDirectory()) return [];
    entries = readdirSync(dir);
  } catch {
    return [];
  }
  const mounts: RawMount[] = [];
  for (const file of entries.sort()) {
    if (!/\.(md|txt)$/.test(file)) continue;
    const label = `${EXTERNAL_DIR}/${file}`;
    const name = file.replace(/\.(md|txt)$/, "");
    if (!NAME_RE.test(name)) {
      warnings.push(`${label}: bad mount name`);
      continue;
    }
    let content: string;
    try {
      const path = join(dir, file);
      if (!statSync(path).isFile()) continue;
      content = readFileSync(path, "utf8");
    } catch {
      warnings.push(`${label}: unreadable`);
      continue;
    }
    const source = parseLine(content, "source");
    if (!source) {
      warnings.push(`${label}: missing source`);
      continue;
    }
    const description = cleanScalar(parseLine(content, "description") ?? "");
    mounts.push({ name, source, ...(description ? { description } : {}) });
  }
  if (mounts.length > 0) {
    warnings.push(`${EXTERNAL_DIR}/: deprecated, use ${REPO_CONFIG}`);
  }
  return mounts;
}

/** Resolve one declared mount to an existing file or folder. */
function materialize(
  raw: RawMount,
  scope: EnvScope,
  repoRoot: string,
  label: string,
): { mount: ExternalMount } | { warning: string } {
  const expanded = expandSource(raw.source, (name) => envValue(name, scope));
  if ("missing" in expanded) {
    return { warning: `${label}: ${raw.name}: unset $${expanded.missing}` };
  }
  let source = expanded.expanded;
  if (!isAbsolute(source)) {
    if (scope === "machine") {
      return { warning: `${label}: ${raw.name}: source must be absolute` };
    }
    // Repo config: relative paths are anchored to the repo root, which is the
    // portable form (`../sibling`). This is not cwd-relative.
    source = resolve(repoRoot, source);
  }
  let resolved: string;
  let isDirectory: boolean;
  try {
    resolved = resolve(source);
    if (!existsSync(resolved)) {
      return { warning: `${label}: ${raw.name}: source not found` };
    }
    isDirectory = statSync(resolved).isDirectory();
  } catch {
    return { warning: `${label}: ${raw.name}: source unreadable` };
  }
  if (!isDirectory) {
    return {
      mount: {
        name: raw.name,
        source: resolved,
        ...(raw.description ? { description: raw.description } : {}),
      },
    };
  }
  // Directory source: a folder or git repo. Readonly regardless of
  // `.machine_code`; that tree only enables remote issue authoring later.
  const gitConfig = gitConfigPath(resolved);
  return {
    mount: {
      name: raw.name,
      source: resolved,
      isFolder: true,
      machineCodePresent: existsSync(join(resolved, ".machine_code")),
      ...(gitConfig ? { gitRoot: resolved, remoteUrl: readRemoteUrl(gitConfig) } : {}),
      ...(raw.description ? { description: raw.description } : {}),
    },
  };
}

/**
 * Load every mount declaration and union them:
 * legacy `external/` < repo `mounts.toml` < machine `mounts.toml`.
 * A later layer wins by name; duplicates inside one layer are skipped after
 * the first. Invalid entries never displace a valid lower-precedence one.
 */
export function getExternalMounts(repoRoot: string): ExternalScanResult {
  try {
    loadEnvFiles(repoRoot);
  } catch {
    // Env loading never fails the scan; unset vars warn per mount.
  }
  const warnings: string[] = [];
  const repoConfig = join(repoRoot, REPO_CONFIG);
  const legacyRepoConfig = join(repoRoot, LEGACY_REPO_CONFIG);
  const usingLegacyRepoConfig = !existsSync(repoConfig) && existsSync(legacyRepoConfig);
  // Once a repo has a tracked config, legacy descriptors are ignored rather
  // than merged: a half-migrated repo must not silently keep two sources, and
  // vendored `external/` trees can contain unrelated markdown.
  const legacy = existsSync(repoConfig) || usingLegacyRepoConfig ? [] : readLegacyMounts(repoRoot, warnings);
  const layers: Array<{
    origin: ExternalMount["origin"];
    scope: EnvScope;
    label: string;
    entries: RawMount[];
  }> = [
    { origin: "legacy", scope: "repo", label: EXTERNAL_DIR, entries: legacy },
    {
      origin: "repo",
      scope: "repo",
      label: usingLegacyRepoConfig ? LEGACY_REPO_CONFIG : REPO_CONFIG_LABEL,
      entries: readTomlMounts(
        usingLegacyRepoConfig ? legacyRepoConfig : repoConfig,
        usingLegacyRepoConfig ? LEGACY_REPO_CONFIG : REPO_CONFIG_LABEL,
        warnings,
      ),
    },
    {
      origin: "machine",
      scope: "machine",
      label: MACHINE_CONFIG_LABEL,
      // The machine file stays directly under the machine home; only the
      // repo file lives inside .machine_code/.
      entries: readTomlMounts(join(machineHome(), "mounts.toml"), MACHINE_CONFIG_LABEL, warnings),
    },
  ];

  const chosen = new Map<string, ExternalMount>();
  for (const layer of layers) {
    const seen = new Set<string>();
    for (const entry of layer.entries) {
      if (seen.has(entry.name)) {
        warnings.push(`${layer.label}: duplicate mount ${entry.name}`);
        continue;
      }
      seen.add(entry.name);
      const result = materialize(entry, layer.scope, repoRoot, layer.label);
      if ("warning" in result) {
        warnings.push(result.warning);
        continue;
      }
      chosen.set(entry.name, { ...result.mount, origin: layer.origin });
    }
  }
  const mounts = [...chosen.values()].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return { mounts, warnings };
}

/** A declared folder mount addressed as `external/<name>[/sub]`. */
export interface MountPathRequest {
  name: string;
  source: string;
  /** Path under the mount source; empty for the mount root. */
  sub: string;
  /** Display label, e.g. `external/geometry/docs`. */
  label: string;
}

/**
 * Map `external/<name>[/sub...]` onto a declared folder mount of `repoRoot`.
 * Paths that do not name a mount return null, so callers keep normal in-repo
 * behavior. Traversal of `sub` is the caller's job (`resolveWithin`), not this
 * parser's.
 */
export function parseMountPath(repoRoot: string, rel: string): MountPathRequest | null {
  const match = /^external\/([A-Za-z0-9-]+)(?:\/([^]*))?$/.exec(rel.trim());
  if (!match) return null;
  const name = match[1]!;
  const sub = (match[2] ?? "").replace(/^\/+|\/+$/g, "");
  const mount = getExternalMounts(repoRoot).mounts.find((m) => m.name === name);
  if (!mount || !mount.isFolder) return null;
  return { name, source: mount.source, sub, label: sub ? `external/${name}/${sub}` : `external/${name}` };
}

function canonicalPath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

/**
 * Map an absolute path that lies in a declared mount back to its mount name.
 * This is the other half of `parseMountPath`: config names the machine path,
 * and a caller that got that path can still use it without the tools treating
 * it as an escape from the worktree.
 */
export function mountPathFor(
  repoRoot: string,
  abs: string,
): { name: string; source: string; rel: string; label: string } | null {
  if (!isAbsolute(abs)) return null;
  const target = canonicalPath(abs);
  for (const mount of getExternalMounts(repoRoot).mounts) {
    const source = canonicalPath(mount.source);
    if (!mount.isFolder) {
      if (target === source) {
        return { name: mount.name, source, rel: "", label: `external/${mount.name}` };
      }
      continue;
    }
    if (target === source) {
      return { name: mount.name, source, rel: "", label: `external/${mount.name}` };
    }
    if (target.startsWith(source + sep)) {
      const rel = target.slice(source.length + 1);
      return { name: mount.name, source, rel, label: `external/${mount.name}/${rel}` };
    }
  }
  return null;
}
