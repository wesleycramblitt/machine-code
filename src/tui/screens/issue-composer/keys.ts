/**
 * machine_code — issue composer keys.
 *
 * Prompt editing, field cycling/editing, and `:!` submit.
 * Modeled closely on the new-run composer key handler.
 */
import { editLine } from "../../edit.js";
import type { TuiState, NewIssueSettings } from "../../state.js";
import type { KeyServices } from "../keys.js";

const KIND_CYCLE = ["ideas", "features", "bugs", "references"] as const;
const PRIORITY_CYCLE = ["low", "medium", "high"] as const;
/** Set a string field on NewIssueSettings by name. */
function setField(s: NewIssueSettings, field: string, value: string): void {
  switch (field) {
    case "acceptance": s.acceptance = value; break;
    case "allow": s.allow = value; break;
    case "post": s.post = value; break;
    case "tags": s.tags = value; break;
    case "depends": s.depends = value; break;
    case "files": s.files = value; break;
    case "keywords": s.keywords = value; break;
  }
}

/** Get a string field from NewIssueSettings by name. */
function getField(s: NewIssueSettings, field: string): string {
  switch (field) {
    case "acceptance": return s.acceptance;
    case "allow": return s.allow;
    case "post": return s.post;
    case "tags": return s.tags;
    case "depends": return s.depends;
    case "files": return s.files;
    case "keywords": return s.keywords;
  }
  return "";
}

/** Default acceptance gates for a given kind and verification state. */
export function defaultAcceptance(kind: string, verification: string): string {
  if (kind === "ideas") return "issue-curation:verify";
  if (kind === "references") return "reference:verify";
  return verification === "verified" ? "build, test" : "build";
}

export function handleIssueComposerKeys(s: TuiState, ctx: KeyServices, data: string): boolean {
  // ── Field edit mode (editing a single comma-text field inline) ──
  if (s.newIssueFieldEdit) {
    if (data === "\x1b") {
      // Cancel: restore undo buffer
      if (s.newIssueFieldUndo !== undefined) {
        setField(s.newIssue, s.newIssueFieldEdit, s.newIssueFieldUndo);
        s.newIssueFieldUndo = undefined;
      }
      s.newIssueFieldEdit = null;
      ctx.draw();
      return true;
    }
    if (data === "\r" || data === "\n") {
      // Confirm field value
      s.newIssueFieldEdit = null;
      s.newIssueFieldUndo = undefined;
      ctx.draw();
      return true;
    }
    const cur = getField(s.newIssue, s.newIssueFieldEdit);
    let { text, cursor } = editLine({ text: cur, cursor: s.newIssueFieldCursor }, data);
    if (text.length > 512) text = text.slice(0, 512);
    cursor = Math.min(cursor, text.length);
    setField(s.newIssue, s.newIssueFieldEdit, text);
    s.newIssueFieldCursor = cursor;
    ctx.draw();
    return true;
  }

  // ── Insert mode (prompt editing) ──
  if (s.newIssueInsert) {
    if (data === "\x1b") { s.newIssueInsert = false; ctx.draw(); return true; }
    if (data === "\r" || data === "\n") data = "\n";
    let { text, cursor } = editLine({ text: s.newIssue.prompt, cursor: s.newIssueCursor }, data);
    if (text.length > 12_000) text = text.slice(0, 12_000);
    cursor = Math.min(cursor, text.length);
    s.newIssue.prompt = text;
    s.newIssueCursor = cursor;
    ctx.draw();
    return true;
  }

  // ── Colon command ──
  if (s.newIssueColon) {
    s.newIssueColon = false;
    if (data === "!") {
      ctx.submitNewIssue();
    }
    ctx.draw();
    return true;
  }

  // ── Confirm discard ──
  if (s.newIssueConfirm) {
    if (data === "y" || data === "Y" || data === "\r" || data === "\n") {
      const wasEditing = s.newIssueEdit !== null;
      s.newIssueConfirm = false;
      s.newIssueEdit = null;
      s.screen = wasEditing ? "issue" : "list";
      ctx.draw();
      return true;
    }
    if (data === "\x1b" || data === "n" || data === "N") {
      s.newIssueConfirm = false;
      ctx.notify("discard cancelled");
    }
    ctx.draw();
    return true;
  }

  // ── Normal mode ──
  if (data === ":") { s.newIssueColon = true; ctx.draw(); return true; }
  if (data === "\x1b") {
    if (s.newIssue.prompt.trim() || s.newIssue.tags.trim() || s.newIssue.keywords.trim() || s.newIssue.depends.trim() || s.newIssue.files.trim() || s.newIssue.acceptance.trim() || s.newIssue.allow.trim() || s.newIssue.post.trim()) {
      s.newIssueConfirm = true;
      ctx.notify("discard unsaved issue? press y to discard and exit, esc to stay");
    } else {
      const wasEditing = s.newIssueEdit !== null;
      s.newIssueEdit = null;
      // Editing an empty composer exits back to the issue; creating exits to the list.
      s.screen = wasEditing ? "issue" : "list";
    }
    ctx.draw();
    return true;
  }
  if (data === "e") { s.newIssueInsert = true; s.newIssueCursor = s.newIssue.prompt.length; ctx.draw(); return true; }
  if (data === "k") {
    if (s.newIssueEdit) { ctx.notify("kind cannot change when editing"); ctx.draw(); return true; }
    const idx = KIND_CYCLE.indexOf(s.newIssue.kind);
    s.newIssue.kind = KIND_CYCLE[(idx + 1) % KIND_CYCLE.length]!;
    s.newIssue.verification = "direct";
    s.newIssue.acceptance = defaultAcceptance(s.newIssue.kind, "direct");
    // Ideas and references never merge implementation work: allow/post
    // scripts belong on the features/bugs they produce.
    if (s.newIssue.kind === "ideas" || s.newIssue.kind === "references") {
      s.newIssue.post = "";
      s.newIssue.allow = "";
    }
    ctx.notify(`kind: ${s.newIssue.kind}`);
    ctx.draw();
    return true;
  }
  if (data === "p") {
    const idx = PRIORITY_CYCLE.indexOf(s.newIssue.priority);
    s.newIssue.priority = PRIORITY_CYCLE[(idx + 1) % PRIORITY_CYCLE.length]!;
    ctx.notify(`priority: ${s.newIssue.priority}`);
    ctx.draw();
    return true;
  }
  if (data === "a") {
    s.newIssueFieldEdit = "acceptance";
    s.newIssueFieldUndo = s.newIssue.acceptance;
    s.newIssueFieldCursor = s.newIssue.acceptance.length;
    ctx.notify("edit acceptance gates (comma separated), Enter to confirm, Esc to cancel");
    ctx.draw();
    return true;
  }
  if (data === "t") {
    s.newIssueFieldEdit = "tags";
    s.newIssueFieldUndo = s.newIssue.tags;
    s.newIssueFieldCursor = s.newIssue.tags.length;
    ctx.notify("edit tags (comma separated), Enter to confirm, Esc to cancel");
    ctx.draw();
    return true;
  }
  if (data === "d") {
    s.newIssueFieldEdit = "depends";
    s.newIssueFieldUndo = s.newIssue.depends;
    s.newIssueFieldCursor = s.newIssue.depends.length;
    ctx.notify("edit depends (comma separated slugs), Enter to confirm, Esc to cancel");
    ctx.draw();
    return true;
  }
  if (data === "f") {
    s.newIssueFieldEdit = "files";
    s.newIssueFieldUndo = s.newIssue.files;
    s.newIssueFieldCursor = s.newIssue.files.length;
    ctx.notify("edit files (comma separated paths or globs), Enter to confirm, Esc to cancel");
    ctx.draw();
    return true;
  }
  if (data === "w") {
    s.newIssueFieldEdit = "keywords";
    s.newIssueFieldUndo = s.newIssue.keywords;
    s.newIssueFieldCursor = s.newIssue.keywords.length;
    ctx.notify("edit keywords (comma separated), Enter to confirm, Esc to cancel");
    ctx.draw();
    return true;
  }
  if (data === "v" && s.newIssue.kind !== "ideas" && s.newIssue.kind !== "references") {
    const cycle = ["direct", "verified"] as const;
    const idx = cycle.indexOf(s.newIssue.verification);
    s.newIssue.verification = cycle[(idx + 1) % cycle.length]!;
    s.newIssue.acceptance = defaultAcceptance(s.newIssue.kind, s.newIssue.verification);
    ctx.notify(`verification: ${s.newIssue.verification}`);
    ctx.draw();
    return true;
  }
  if (data === "l" && s.newIssue.kind !== "ideas" && s.newIssue.kind !== "references") {
    s.newIssueFieldEdit = "allow";
    s.newIssueFieldUndo = s.newIssue.allow;
    s.newIssueFieldCursor = s.newIssue.allow.length;
    ctx.notify("edit allow-once scripts (bare script names), Enter to confirm, Esc to cancel");
    ctx.draw();
    return true;
  }
  if (data === "s" && s.newIssue.kind !== "ideas" && s.newIssue.kind !== "references") {
    s.newIssueFieldEdit = "post";
    s.newIssueFieldUndo = s.newIssue.post;
    s.newIssueFieldCursor = s.newIssue.post.length;
    ctx.notify("edit post-merge scripts: script:<name> [args], comma separated; Enter to confirm, Esc to cancel");
    ctx.draw();
    return true;
  }
  if (data === "r") {
    s.newIssue.review = s.newIssue.review === "human" ? "none" : "human";
    ctx.notify(`review: ${s.newIssue.review}`);
    ctx.draw();
    return true;
  }

  ctx.draw();
  return true;
}