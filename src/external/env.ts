/**
 * machine_code — external mount descriptors.
 *
 * Repo-root directory `<repo>/external/` holds descriptor
 * files that advertise cross-repo working sets to agents on runs. Each
 * descriptor is a small text file (`.md` or `.txt`) with a strict front-matter
 * block:
 *
 *   source: <absolute filesystem path>   (required; must exist; file, folder, or git repo)
 *   description: <one line>              (optional)
 *
 * `source` may reference environment variables as `$NAME` or `${NAME}` and a
 * leading `~` for the home directory. Variables come from the shell or the
 * repo `.env` file (see `src/env.ts`: `.env` files load from the working
 * directory up to the filesystem root, plus the machine home `.env`, without
 * overriding already-exported variables). A descriptor whose variable is
 * unset is skipped with a warning.
 *
 * The descriptor file name is the mount name: `external/platform.md` is the
 * `platform` mount. The name must be alphanumerics + dashes.
 *
 * Mounted bodies live on arbitrary host paths (other repos, /tmp, a remote
 * mount). They are readonly mounts, never repository files, so the context
 * assembler must inline their bodies rather than reference the symbol map.
 * A file source mounts a single readonly file. A directory source mounts a
 * folder. When the directory is a git repo (has a `.git`), the root and
 * remote URL are recorded. Directory mounts are readonly regardless of
 * whether they carry a `.machine_code/` tree; that tree only enables remote
 * issue authoring for the mount. No issue scanning or building is done on a
 * mount.
 * The parser returns an ordered list of `{ name, description, source, ... }`,
 * skipping malformed, missing-source, invalid-file-name, or nonexistent-path
 * descriptors while surfacing a warning for each skipped one.
 */
import { existsSync, readFileSync, readdirSync, realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import { homedir } from "node:os";
import { loadEnvFiles } from "../env.js";

export interface ExternalMount {
  /** Mount slug, derived from the descriptor file name. */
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
}

export interface ExternalScanResult {
  mounts: ExternalMount[];
  /** One warning per skipped/malformed descriptor. */
  warnings: string[];
}

const NAME_RE = /^[A-Za-z0-9-]+$/;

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

/** `source: <path>` front-matter line. */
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
 * so the caller can skip the descriptor instead of mounting the wrong path.
 */
function expandSource(raw: string): { expanded: string } | { missing: string } {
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
      const value = process.env[name];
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

/** Canonical repo-specific descriptor directory. */
export const EXTERNAL_DIR = "external";

/**
 * Scan `<repo>/external/` and parse every descriptor file. Files are ordered
 * by name (deterministic); malformed descriptors are skipped with a warning,
 * never thrown. A nonexistent or non-directory `external/` silently yields
 * no mounts.
 */
export function getExternalMounts(repoRoot: string): ExternalScanResult {
  try {
    loadEnvFiles(repoRoot);
  } catch {
    // Env loading never fails the scan; unset vars warn per descriptor.
  }
  const mounts: ExternalMount[] = [];
  const warnings: string[] = [];

  const scan = (dirName: string): void => {
    const dir = join(repoRoot, dirName);
    let entries: string[];
    try {
      if (!existsSync(dir) || !statSync(dir).isDirectory()) return;
      entries = readdirSync(dir);
    } catch {
      // An unreadable descriptor dir is not a run failure.
      return;
    }

    for (const file of entries.sort()) {
      if (!/\.(md|txt)$/.test(file)) continue;
      const label = `${dirName}/${file}`;
      const name = file.replace(/\.(md|txt)$/, "");
      if (!NAME_RE.test(name)) {
        warnings.push(`${label}: bad mount name`);
        continue;
      }
      const path = join(dir, file);
      let content: string;
      try {
        if (!statSync(path).isFile()) continue;
        content = readFileSync(path, "utf8");
      } catch {
        warnings.push(`${label}: unreadable`);
        continue;
      }
      const rawSource = parseLine(content, "source");
      const description = cleanScalar(parseLine(content, "description") ?? "");
      const declaredName = cleanScalar(parseLine(content, "name") ?? "");
      if (declaredName && declaredName !== name) {
        warnings.push(`${label}: name ignored (${declaredName})`);
      }
      if (!rawSource) {
        warnings.push(`${label}: missing source`);
        continue;
      }
      const expanded = expandSource(rawSource);
      if ("missing" in expanded) {
        warnings.push(`${label}: unset $${expanded.missing}`);
        continue;
      }
      const source = expanded.expanded;
      if (mounts.some((m) => m.name === name)) {
        warnings.push(`${label}: duplicate mount name`);
        continue;
      }
      // Resolve with realpath so the mounted target's canonical path is
      // reported. It must be absolute and exist at run time; a file or a
      // directory are both accepted.
      if (!isAbsolute(source)) {
        const shown = source.length > 60 ? `${source.slice(0, 60)}…` : source;
        // An invisible or lookalike character cannot be seen in the message,
        // so name the first non-ASCII codepoint in it.
        const odd = [...source].find((ch) => (ch.codePointAt(0) ?? 0) > 0x7e);
        const hex = odd ? (odd.codePointAt(0) ?? 0).toString(16).toUpperCase().padStart(4, "0") : "";
        warnings.push(`${label}: source not absolute (${shown}${hex ? `; U+${hex}` : ""})`);
        continue;
      }
      let resolved: string;
      let isDirectory: boolean;
      try {
        resolved = resolve(source);
        if (!existsSync(resolved)) {
          warnings.push(`${label}: source does not exist`);
          continue;
        }
        isDirectory = statSync(resolved).isDirectory();
      } catch {
        warnings.push(`${label}: source unreadable`);
        continue;
      }
      if (!isDirectory) {
        mounts.push({ name, source: resolved, ...(description ? { description } : {}) });
        continue;
      }
      // Directory source: a folder or git repo. Readonly regardless of
      // `.machine_code`; that tree only enables remote issue authoring later.
      const gitConfig = gitConfigPath(resolved);
      const machineMount: ExternalMount = {
        name,
        source: resolved,
        isFolder: true,
        machineCodePresent: existsSync(join(resolved, ".machine_code")),
        ...(gitConfig ? { gitRoot: resolved, remoteUrl: readRemoteUrl(gitConfig) } : {}),
        ...(description ? { description } : {}),
      };
      mounts.push(machineMount);
    }
  };

  scan(EXTERNAL_DIR);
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
 * Descriptor files (`external/<name>.md`) and prefixes that do not name a
 * mount return null, so callers keep normal in-repo behavior. Traversal of
 * `sub` is the caller's job (`resolveWithin`), not this parser's.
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
 * This is the other half of `parseMountPath`: a descriptor names the machine
 * path, and a caller that got that path can still use it without the tools
 * treating it as an escape from the worktree.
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
