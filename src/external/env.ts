/**
 * machine_code — external mount descriptors.
 *
 * Repo-root directory `<repo>/.external/` (hidden like .git) holds descriptor
 * files that advertise cross-repo working sets to agents on runs. Each
 * descriptor is a small text file (`.md` or `.txt`) with a strict front-matter
 * block:
 *
 *   source: <absolute filesystem path>   (required; must exist and be a file)
 *   name: <slug, alphanumerics+dashes>   (required; unique across the repo)
 *   description: <one line>              (optional)
 *
 * Mounted bodies live on arbitrary host paths (other repos, /tmp, a remote
 * mount). They are readonly mounts, never repository files, so the context
 * assembler must inline their bodies rather than reference the symbol map.
 * The parser returns an ordered list of `{ name, description, source }`,
 * skipping malformed, missing-source, missing-name, or nonexistent-path
 * descriptors while surfacing a warning for each skipped one.
 */
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";

export interface ExternalMount {
  /** Slug, alphanumerics + dashes, unique across the repo. */
  name: string;
  /** One line the agent can read (optional). */
  description?: string;
  /** Absolute resolved path to the mounted file (must exist at run time). */
  source: string;
}

export interface ExternalScanResult {
  mounts: ExternalMount[];
  /** One warning per skipped/malformed descriptor. */
  warnings: string[];
}

const NAME_RE = /^[A-Za-z0-9-]+$/;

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
 * Scan `<repo>/.external/` and parse every descriptor file. Files are ordered
 * by name (deterministic); malformed descriptors are skipped with a warning,
 * never thrown. A nonexistent or non-directory `.external/` silently yields
 * no mounts.
 */
export function getExternalMounts(repoRoot: string): ExternalScanResult {
  const mounts: ExternalMount[] = [];
  const warnings: string[] = [];
  const dir = join(repoRoot, ".external");
  let entries: string[];
  try {
    if (!existsSync(dir) || !statSync(dir).isDirectory()) return { mounts, warnings };
    entries = readdirSync(dir);
  } catch {
    // Unreadable .external is not a run failure; there are simply no mounts.
    return { mounts, warnings };
  }

  for (const file of entries.sort()) {
    if (!/\.(md|txt)$/.test(file)) continue;
    const path = join(dir, file);
    const label = `.external/${file}`;
    let content: string;
    try {
      if (!statSync(path).isFile()) continue;
      content = readFileSync(path, "utf8");
    } catch {
      warnings.push(`skipped external descriptor ${label}: unreadable`);
      continue;
    }
    const source = parseLine(content, "source");
    const name = parseLine(content, "name");
    const description = parseLine(content, "description");
    if (!source) {
      warnings.push(`skipped external descriptor ${label}: missing source`);
      continue;
    }
    if (!name || !NAME_RE.test(name)) {
      warnings.push(`skipped external descriptor ${label}: missing or invalid name`);
      continue;
    }
    if (mounts.some((m) => m.name === name)) {
      warnings.push(`skipped external descriptor ${label}: duplicate name ${name}`);
      continue;
    }
    // Resolve with realpath so the mounted file's canonical path is reported.
    // It must be absolute, exist, and be a regular file at run time.
    if (!isAbsolute(source)) {
      warnings.push(`skipped external descriptor ${label}: source is not absolute`);
      continue;
    }
    let resolved: string;
    try {
      resolved = resolve(source);
      if (!existsSync(resolved) || !statSync(resolved).isFile()) {
        warnings.push(`skipped external descriptor ${label}: source does not exist or is not a file`);
        continue;
      }
    } catch {
      warnings.push(`skipped external descriptor ${label}: source is unreadable`);
      continue;
    }
    mounts.push({ name, source: resolved, ...(description ? { description } : {}) });
  }

  return { mounts, warnings };
}
