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
 * remote URL are recorded. Directory mounts are metadata only: they are kept
 * only when a `.machine_code/` tree is present, and no issue scanning or
 * building is done on them.
 * The parser returns an ordered list of `{ name, description, source, ... }`,
 * skipping malformed, missing-source, missing-name, or nonexistent-path
 * descriptors while surfacing a warning for each skipped one.
 */
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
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
  /** True when the directory mount has a `.machine_code/` tree present. */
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

/**
 * Expand a leading `~` to the home directory and `$NAME` / `${NAME}`
 * references from `process.env`. Returns a `{ missing }` result when a
 * referenced variable (or HOME for `~`) is unset, so the caller can skip the descriptor with a warning
 * instead of mounting the wrong path.
 */
function expandSource(raw: string): { expanded: string } | { missing: string } {
  let out = raw;
  if (out === "~" || out.startsWith("~/")) {
    const home = process.env.HOME ?? process.env.USERPROFILE;
    if (!home) return { missing: "HOME" };
    out = home + out.slice(1);
  }
  let missing: string | undefined;
  out = out.replace(/\$(?:\{([A-Za-z_][A-Za-z0-9_]*)\}|([A-Za-z_][A-Za-z0-9_]*))/g, (match, braced, plain) => {
    const name = (braced ?? plain) as string;
    const value = process.env[name];
    if (value === undefined) {
      missing = name;
      return match;
    }
    return value;
  });
  if (missing) return { missing };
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
        warnings.push(`skipped external descriptor ${label}: file name must be alphanumerics or dashes`);
        continue;
      }
      const path = join(dir, file);
      let content: string;
      try {
        if (!statSync(path).isFile()) continue;
        content = readFileSync(path, "utf8");
      } catch {
        warnings.push(`skipped external descriptor ${label}: unreadable`);
        continue;
      }
      const rawSource = parseLine(content, "source");
      const description = parseLine(content, "description");
      const declaredName = parseLine(content, "name");
      if (declaredName && declaredName !== name) {
        warnings.push(
          `external descriptor ${label}: ignoring name: ${declaredName}; the file name ${name} is the mount name`,
        );
      }
      if (!rawSource) {
        warnings.push(`skipped external descriptor ${label}: missing source`);
        continue;
      }
      const expanded = expandSource(rawSource);
      if ("missing" in expanded) {
        warnings.push(`skipped external descriptor ${label}: source references unset environment variable ${expanded.missing}`);
        continue;
      }
      const source = expanded.expanded;
      if (mounts.some((m) => m.name === name)) {
        warnings.push(`skipped external descriptor ${label}: duplicate name ${name}`);
        continue;
      }
      // Resolve with realpath so the mounted target's canonical path is
      // reported. It must be absolute and exist at run time; a file or a
      // directory are both accepted.
      if (!isAbsolute(source)) {
        warnings.push(`skipped external descriptor ${label}: source is not absolute`);
        continue;
      }
      let resolved: string;
      let isDirectory: boolean;
      try {
        resolved = resolve(source);
        if (!existsSync(resolved)) {
          warnings.push(`skipped external descriptor ${label}: source does not exist`);
          continue;
        }
        isDirectory = statSync(resolved).isDirectory();
      } catch {
        warnings.push(`skipped external descriptor ${label}: source is unreadable`);
        continue;
      }
      if (!isDirectory) {
        mounts.push({ name, source: resolved, ...(description ? { description } : {}) });
        continue;
      }
      // Directory source: a folder or git repo. Detect `.git` presence and
      // record root + remote URL. These are metadata only: keep the mount only
      // when a `.machine_code/` tree is present. No issue scanning or building.
      if (!existsSync(join(resolved, ".machine_code"))) {
        warnings.push(`skipped external descriptor ${label}: directory source has no .machine_code tree`);
        continue;
      }
      const gitConfig = gitConfigPath(resolved);
      const machineMount: ExternalMount = {
        name,
        source: resolved,
        isFolder: true,
        machineCodePresent: true,
        ...(gitConfig ? { gitRoot: resolved, remoteUrl: readRemoteUrl(gitConfig) } : {}),
        ...(description ? { description } : {}),
      };
      mounts.push(machineMount);
    }
  };

  scan(EXTERNAL_DIR);
  return { mounts, warnings };
}
