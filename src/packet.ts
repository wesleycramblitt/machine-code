/**
 * machine_code — the internal task spec passed from an issue to the runner.
 *
 * This is a runtime shape, not a file format: issue files are the work tree,
 * and their `verify` list becomes `acceptance`.
 */

export interface PacketAcceptance {
  command: string; // named command, e.g. typescript:test
  args?: Record<string, unknown>;
}

export interface TaskPacket {
  id: string;
  /** Issue kind, when the packet came from an issue. Gate resolution uses it
   * to keep curation runs on curation gates and build runs on build gates. */
  kind?: "ideas" | "features" | "bugs" | "references";
  budget_tokens?: number;
  goal: string;
  context: string[];
  constraints: string[];
  acceptance: PacketAcceptance[];
  /** Runner-owned repo scripts executed after the branch merges to main
   * (per-issue `post:` list): work that must always run once this issue
   * lands. Distinct from acceptance gates, and from scripts the
   * engineer runs as part of its own work. */
  post?: PacketAcceptance[];
  /** direct: code only; verified: code + tests. */
  verification?: "direct" | "verified";
  /** Human-provided search phrases from the issue's `keywords:` header. */
  keywords?: string[];
  /** Exact central-store citations from the issue's `references:` header. */
  references?: string[];
}