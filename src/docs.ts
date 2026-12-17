/**
 * machine_code — documentation sources.
 *
 * Docs are discovered by extension, not by a `docs/` directory convention.
 * Only text formats are sources here: binary documents cannot be inlined into
 * a prompt. Gitignored files never reach the repo map (`git ls-files --others
 * --exclude-standard`), and generated/build directories are skipped explicitly
 * even when a project commits them.
 */
/** Text documentation formats recognized as `docs:` context sources. */
export const DOC_EXTENSIONS = [".md", ".txt", ".csv"] as const;

const SKIPPED_PREFIXES = [
  ".git/",
  ".machine_code/",
  "node_modules/",
  "dist/",
  "build/",
  "out/",
  "vendor/",
  ".next/",
  "target/",
  "coverage/",
];

/** True when a repo-relative path is a documentation source. */
export function isDocPath(path: string): boolean {
  if (SKIPPED_PREFIXES.some((prefix) => path.startsWith(prefix))) return false;
  const lower = path.toLowerCase();
  return DOC_EXTENSIONS.some((ext) => lower.endsWith(ext));
}
