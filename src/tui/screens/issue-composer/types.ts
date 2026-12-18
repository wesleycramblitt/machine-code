/**
 * machine_code — new-issue composer contract.
 *
 * Props in, frame out. Simpler than the new-run composer: no context
 * tabs, no model picker, no preview. Just the prompt box + settings
 * panel + actions footer.
 */
import type { Viewport } from "../types.js";

export interface IssueComposerProps extends Viewport {
  settings: {
    kind: "ideas" | "features" | "bugs" | "references";
    priority: "low" | "medium" | "high";
    acceptance: string;
    tags: string;
    depends: string;
    files: string;
    keywords: string;
    /** Comma-separated script names allowed for this issue's runs only. */
    allow: string;
    /** Comma-separated post-merge scripts (`script:<name> [args]`). */
    post: string;
    verification: "direct" | "verified";
    review: "none" | "human";
    prompt: string;
  };
  repoRoot: string;
  insert: boolean;
  cursor: number;
  colon: boolean;
  confirm: boolean;
  /** Name of the field being edited inline, if any. */
  fieldEdit: string | null;
  /** Cursor column (code units) inside the field being edited (valid while fieldEdit is set). */
  fieldCursor: number;
  /** True when editing an existing issue (orange Update badge). */
  editing?: boolean;
}

export interface IssueComposerFrame {
  body: string[];
  actions: string;
  secondary: string;
  /** Pin the prompt and controls to the bottom of the body area. */
  bottomAlign: { above: string[]; block: string[]; filler?: string } | null;
}