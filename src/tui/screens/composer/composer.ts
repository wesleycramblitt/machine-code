/**
 * machine_code — new-run composer screen.
 *
 * Pure-ish render of the run composer: agent/preset/verify controls, the
 * issue link, context tabs (issues, skills, scripts, tools, codebase,
 * references, prompt, files), the prompt box, and the
 * model/issue picker overlays. Props carry snapshots of composer state;
 * the frame returns rendered content plus updated cursor derivations.
 * The skill-mode memo map is mutated in place (render-derived, read by
 * the space-cycle key).
 */
import { statSync } from "node:fs";
import { join } from "node:path";
import {
  B, BL, C, D, G, GR, M, R, RED, W, Y, PANEL_BG, START_BG, WHITE,
  PURPLE_FG,
  agentTone, background, command, commandBadge, contextTone, fit,
  fmtContext, fmtMoney, fmtTokens, joinCommands, modelPriceText, modelReasonLabel,
  modelReasonRank, modelReasonText, selected, trunc, visible,
  wrapText, wrapTokenList,
} from "../../format.js";
import { withCursor } from "../../edit.js";
import { layout } from "../../../paths.js";
import { ENGINEER_WORK_STATUSES, findIssue, listIssues, singleLine } from "../../../plan/issues.js";
import { agentDef } from "../../../agents.js";
import { resolveAgent } from "../../../agents/config.js";
import { roleSkillPresets } from "../../../agents.js";
import { defaultSkillsFor, resolveSkillMode, skillMetas, type SkillMode } from "../../../context/references.js";
import { contextBudget } from "../../../context/budget.js";
import { listArtifacts } from "../../../artifacts/registry.js";
import { listReferenceEntries } from "../../../references/store.js";
import { readCachedMap } from "../../../map/deterministic.js";
import type { FileHint } from "../../../map/suggest.js";
import { getExternalMounts } from "../../../external/env.js";
import { capFor } from "../../../context/preview.js";
import { isDocPath } from "../../../docs.js";
import { scriptCommands } from "../../../commands/scripts.js";
import { trustedScriptNames } from "../../../scripts-config.js";

import { skillListItems, toolListItems, tokensForChars } from "../../tools.js";
import { loadAvailability } from "../../../availability.js";
import { clipLines } from "../types.js";
import type { ComposerFrame, ComposerProps, ContextPanelItem } from "./types.js";

export function renderComposer(props: ComposerProps): ComposerFrame {
  const { cols, bodyH, theme, toast, run, repoRoot, home } = props;
  const { insert, cursor, colon } = props;
  const { contextFiltering } = props;
  const contextFilterRaw: string = props.contextFilter;
  const { excluded, included, skillModes, skillShown, preview, pickers, scriptAllow } = props;
  const issueMode = props.issueMode ?? "primary";
  let contextTab: number = props.contextTab;
  let contextItem = props.contextItem;
  const contextItemKey = props.contextItemKey;
  let contextSectionKey = "";
  let contextItemKeys: string[] = [];
  let contextItemAvailable: boolean[] = [];
  let modelPickSel = pickers.model?.sel ?? 0;
  let itemPickSel = pickers.issue?.sel ?? 0;
  const modelPickActive = pickers.model !== null;
  const itemPickActive = pickers.issue !== null;
  const modelEntries = pickers.model?.entries ?? [];
  const modelSort = pickers.model?.sort ?? "fit";
  const modelText = pickers.model?.text ?? "";
  const issueList = pickers.issue?.list ?? [];
  const issueText = pickers.issue?.text ?? "";
  let body: string[] = [];
  let actions = "";
  let secondary = "";
  let secondaryStyled = false;
  let bottomAlign: { above: string[]; block: string[]; filler?: string } | null = null;
  let footerMapTokens: string[] = [];
  let footerBandTone = "";
  let footerCtx = "";

  footerMapTokens = props.mapTokens(repoRoot);
  footerBandTone = theme.bodyBg;
    const ctx = preview.context;
  // Effective agent definition for the role being configured: floors and the
  // output estimate come from the shipped agent data, not a repo policy file.
  const ap: any = agentDef(layout(repoRoot), run.agent);
  const newRunIssue = run.item ? findIssue(layout(repoRoot), run.item) : undefined;
  const displayAgent = run.agent ? `${run.agent[0]!.toUpperCase()}${run.agent.slice(1)}` : run.agent;
  const resolvedAgent = resolveAgent(layout(repoRoot), run.agent, {
    machineOverrides: preview.machine?.agents[run.agent],
    runOverrides: {
      approval: run.approval,
      ambiguity: run.ambiguity,
    },
    verification: newRunIssue?.verification ?? "direct",
  });
  const issueOutcome = (() => {
    const refCount = [...included].filter(
      (key) => key.startsWith("issue:") && (!run.item || !key.endsWith(`/${run.item}.md`)),
    ).length;
    const refs = refCount > 0 ? ` · ${refCount} reference${refCount === 1 ? "" : "s"}` : "";
    if (run.item) {
      if (!newRunIssue) return `issue file is missing${refs}`;
      return `main: ${newRunIssue.status} · review ${newRunIssue.review}${refs}`;
    }
    return `no main issue · run is untracked${refs}`;
  })();
  
  const itemsFor = (kinds: readonly string[]) =>
    ctx.sources
      .filter((source) => kinds.includes(source.kind))
      .map((source) => ({
        text: source.note ? `${source.ref} · ${source.note}` : source.ref,
        chars: source.chars,
        exists: source.exists,
        key: `${source.kind}:${source.ref}`,
      }));
  const referencedToolChars = new Map(
    ctx.sources.filter((source) => source.kind === "tool").map((source) => [source.ref, source.chars]),
  );
  const newRunLayout = layout(repoRoot);
  const artifacts = listArtifacts(newRunLayout);
  const toolItems = toolListItems(
    resolvedAgent.def.tools,
    artifacts
      .filter((artifact) => artifact.kind === "tool")
      .map((artifact) => ({ name: artifact.name, description: artifact.description })),
    referencedToolChars,
  );
  // readCachedMap is itself memoized per root, so listing files stays cheap.
  const cachedMap = readCachedMap(repoRoot);
  const runIssue = run.item ? findIssue(newRunLayout, run.item) : null;
  // Hint scoring walks the whole cached map (~70-130ms on a 37k-file repo).
  // It is computed with the rest of the cached preview, never per frame or
  // per keystroke; the TUI root refreshes it on the preview TTL.
  const fileHints: FileHint[] = preview.fileHints ?? [];
  const suggestedFiles = new Map(fileHints.map((hint) => [hint.path, hint]));
  const issueItems: ContextPanelItem[] = [];
  // Issue rows always render from the issue tree (slug form), never from
  // preview sources: included rows must not jump to the top or flip to a
  // full path just because they were selected.
  // Actionable issues for the selected agent (the main-issue candidates),
  // plus done/researched issues as reference rows. References are
  // opt-in context; the run never attaches to them.
  for (const issue of listIssues(newRunLayout)) {
    // Filter by agent kind.
    if (run.agent === "architect" && issue.kind !== "ideas") continue;
    if (run.agent === "reference" && issue.kind !== "references") continue;
    if (run.agent !== "architect" && run.agent !== "reference" && issue.kind !== "features" && issue.kind !== "bugs") continue;
    if (run.agent === "architect" && issue.kind !== "ideas") continue;
    const actionable =
      run.agent === "engineer"
        ? (ENGINEER_WORK_STATUSES as readonly string[]).includes(issue.status)
        : run.agent === "reference"
          ? issue.status === "todo"
          : issue.status === "needs-research";
    const referenceOnly = issue.status === "done" || issue.status === "researched";
    // Engineer: todo, failed attempts, or a legacy blocked state — plus
    // done/researched as references. Anything else (e.g. needs-human-review)
    // stays out of the run composer.
    if (!actionable && !referenceOnly) continue;
    const key = `issue:${issue.rel}`;
    let size = 0;
    let mtime = 0;
    try {
      const st = statSync(join(newRunLayout.repoRoot, issue.rel));
      size = st.size;
      mtime = st.mtimeMs;
    } catch {
      // keep the row visible with an unknown size
    }
    issueItems.push({
      text: run.item === issue.slug
        ? `${issue.slug} · ${issue.kind} [${issue.status}] · main issue`
        : referenceOnly
          ? `${issue.slug} · ${issue.kind} [${issue.status}] · reference`
          : `${issue.slug} · ${issue.kind} [${issue.status}] · available`,
      chars: size,
      exists: true,
      key,
      available: true,
      counted: false,
      mtime,
    });
  }
  // Both modes list everything; the mode only changes what space does and
  // how keeps are colored. The main row is labeled and keeps green.
  const mainIssueKey = run.item ? `issue:${runIssue?.rel ?? ""}` : null;
  // Included rows for issues missing from the tree (moved/deleted files):
  // keep a slug-form fallback so nothing renders as a bare path.
  for (const key of included) {
    if (!key.startsWith("issue:")) continue;
    if (issueItems.some((item) => item.key === key)) continue;
    const slug = key.slice("issue:".length).split("/").pop()?.replace(/\.md$/, "") ?? key;
    let size = 0;
    try {
      size = statSync(join(newRunLayout.repoRoot, key.slice("issue:".length))).size;
    } catch {
      // keep the row visible with an unknown size
    }
    issueItems.push({
      text: `${slug} · missing · reference`,
      chars: size,
      exists: false,
      key,
      available: true,
      counted: false,
    });
  }
  // The issues list itself never re-sorts: the manual sort below applies
  // per-tab at render time. Selecting never re-sorts by itself.
  const issuesSectionItems = issueItems;
  const fileItems: ContextPanelItem[] = itemsFor(["file"]);
  // Map rows carry real mtimes so the recent sort orders files, not the
  // arbitrary scan order of the map.
  for (const item of fileItems) {
    const abs = join(repoRoot, item.key.slice("file:".length));
    try {
      item.mtime = statSync(abs).mtimeMs;
    } catch {
      // missing file: undefined mtime sinks it in the recent sort
    }
  }
  const knownFiles = new Set(fileItems.map((item) => item.key));
  // Paths that belong to other context sections; exclude from the file tab.
  // Documentation files live under Docs regardless of their directory.
  const excludedFilePrefixes = [
    ".machine_code/issues/", ".machine_code/skills/", ".machine_code/tools/",
    ".machine_code/scripts/", ".machine_code/references/",
    "node_modules/", ".git/",
  ];
  for (const file of cachedMap?.files ?? []) {
    if (excludedFilePrefixes.some((prefix) => file.path.startsWith(prefix))) continue;
    if (isDocPath(file.path)) continue;
    const key = `file:${file.path}`;
    if (knownFiles.has(key)) continue;
    const hint = suggestedFiles.get(file.path);
    const hintLabel = !hint
      ? "available"
      : hint.matched.length > 0
        ? `suggested: ${hint.matched.slice(0, 3).join(", ")}`
        : "suggested";
    let mtime = 0;
    try {
      mtime = statSync(join(repoRoot, file.path)).mtimeMs;
    } catch {
      // missing file: mtime 0 sinks it in the recent sort
    }
    fileItems.push({
      text: `${file.path} · ${hintLabel}`,
      chars: file.bytes,
      exists: true,
      key,
      available: true,
      counted: false,
      mtime,
    });
  }
  // Attached references first, then every store bundle as
  // an available row the user can search and opt into with space.
  const referenceItems: ContextPanelItem[] = itemsFor(["reference"]);
  const attachedCitations = new Set(ctx.artifacts.references);
  const attachedPaths = new Set(
    ctx.sources
      .filter((source) => source.kind === "reference")
      .map((source) => source.ref.split("#")[0]),
  );
  for (const entry of listReferenceEntries(newRunLayout)) {
    if (attachedCitations.has(entry.citation)) continue;
    const rel = entry.path.split("#")[0];
    if (attachedPaths.has(rel) || attachedPaths.has(entry.citation)) continue;
    // Attached references keep their row either way: once opted in they
    // stay visible. Every store bundle lists as an available row.
    referenceItems.push({
      text: `${entry.citation} · available`,
      chars: Math.min(entry.bytes, 8 * 1024),
      exists: entry.exists,
      key: `reference:${entry.citation}`,
      available: true,
      counted: false,
      mtime: entry.mtime,
    });
  }
  const scriptItems: ContextPanelItem[] = itemsFor(["script"]);
  const knownScripts = new Set(scriptItems.map((item) => item.key));
  // Every discovered script lists with its execution state. Untrusted scripts
  // are blocked by default; Space grants "allow once" for this run only.
  // Trust itself is config (allowed_scripts.toml) and is never set from here.
  const trustedScripts = trustedScriptNames(repoRoot);
  for (const [commandName, spec] of scriptCommands(repoRoot)) {
    const name = commandName.slice("script:".length);
    const key = `script:${name}`;
    if (knownScripts.has(key)) continue;
    const state = trustedScripts.has(name) ? "trusted" : scriptAllow.has(name) ? "allow once" : "block";
    scriptItems.push({
      text: `script:${name} · ${state}`,
      chars: 0,
      exists: true,
      key,
      available: false,
      counted: false,
      mtime: 0,
    });
    void spec;
  }
  const docItems: ContextPanelItem[] = itemsFor(["docs"]);
  const knownDocs = new Set(docItems.map((item) => item.key));
  for (const file of cachedMap?.files ?? []) {
    // Docs are any text documentation file, not a `docs/` directory. The
    // extension is shown so a .md reads differently from a .csv.
    if (!isDocPath(file.path)) continue;
    const key = `docs:${file.path}`;
    if (knownDocs.has(key)) continue;
    let mtime = 0;
    try {
      mtime = statSync(join(repoRoot, file.path)).mtimeMs;
    } catch {
      // missing file: mtime 0 sinks it in the recent sort
    }
    docItems.push({
      text: `${file.path} · ${file.path.slice(file.path.lastIndexOf(".") + 1)} · available`,
      chars: file.bytes,
      exists: true,
      key,
      available: true,
      counted: false,
      mtime,
    });
  }
  const skillSources = ctx.sources.filter((source) => source.kind === "skill");
  const aggregateSkill = skillSources.find((source) => /^\d+ skills$/.test(source.ref));
  const skillDefaults = defaultSkillsFor({
    agent: run.agent,
    verification: runIssue?.verification ?? "direct",
  });
  const skillPresets = roleSkillPresets(run.agent);
  const skillOverrides = Object.fromEntries(skillModes);
  const skillModeOf = (name: string): SkillMode => {
    if (excluded.has(`skill:${name}`)) return "exclude";
    return resolveSkillMode(name, {
      presets: skillPresets,
      declared: skillDefaults,
      overrides: skillOverrides,
    });
  };
  // Every installed skill is visible so it can be opted into. Only the
  // role's defaults and explicit includes carry description chars in the
  // prompt; the rest are available rows at zero cost.
  const allSkillMetas = skillMetas(newRunLayout);
  const includeOverrides = Object.entries(skillOverrides)
    .filter(([, mode]) => mode === "include")
    .map(([name]) => name);
  const visibleSkillNames = new Set([...skillDefaults, ...includeOverrides]);
  const visibleSkillMetas = allSkillMetas.filter((skill) => visibleSkillNames.has(skill.name));
  const skillItems: ContextPanelItem[] = skillListItems(
    visibleSkillMetas,
    aggregateSkill?.chars ?? 0,
  );
  const listedSkills = new Set(visibleSkillMetas.map((skill) => skill.name));
  for (const skill of allSkillMetas) {
    if (listedSkills.has(skill.name)) continue;
    skillItems.push({
      text: `${skill.name} · ${skill.description}`,
      chars: 0,
      exists: true,
      key: `skill:${skill.name}`,
    });
  }
  const bodyChars = new Map<string, number>();
  for (const source of skillSources) {
    if (source === aggregateSkill) continue;
    bodyChars.set(source.ref, (bodyChars.get(source.ref) ?? 0) + source.chars);
  }
  // Three modes per skill: include (description + body, marked ✓ body),
  // on-demand (description only, pulled with the skill tool), exclude (✕).
  // Space cycles include → on-demand → exclude. Tags sit right after the name
  // so row truncation cannot hide them. Active modes sort first.
  const tagLocked = (text: string, tags: string[]): string => {
    if (tags.length === 0) return text;
    const insert = ` · ${tags.join(" · ")}`;
    const sep = text.indexOf(" · ");
    return sep < 0 ? text + insert : text.slice(0, sep) + insert + text.slice(sep);
  };
  skillShown.clear();
  for (const item of skillItems) {
    const name = item.key.slice("skill:".length);
    const mode = skillModeOf(name);
    skillShown.set(name, mode);
    const tags: string[] = [];
    if (mode === "include") {
      item.chars += bodyChars.get(name) ?? 0;
      tags.push("body");
    } else if (mode === "on-demand") {
      tags.push("on-demand");
    }
    item.text = tagLocked(item.text, tags);
    bodyChars.delete(name);
  }
  for (const [name, chars] of bodyChars) {
    const mode = skillModeOf(name);
    skillShown.set(name, mode);
    if (mode === "exclude") continue;
    const tags: string[] = [mode === "include" ? "body" : "on-demand"];
    skillItems.push({
      text: tagLocked(name, tags),
      chars: mode === "include" ? chars : 0,
      exists: true,
      key: `skill:${name}`,
    });
  }
  // Defaults the agent wants but no SKILL.md provides: visible as missing
  // instead of silently absent.
  const knownSkillNames = new Set(skillItems.map((item) => item.key.slice("skill:".length)));
  for (const name of skillDefaults) {
    if (knownSkillNames.has(name)) continue;
    knownSkillNames.add(name);
    skillShown.set(name, skillModeOf(name));
    skillItems.push({ text: `${name} · default · missing`, chars: 0, exists: false, key: `skill:${name}` });
  }
  // Row order stays fixed per section (build order) regardless of include/
  // exclude/mode state: the render marks (✓ / ✕ / · / mode tags) convey state,
  // so re-sorting would only make rows and the cursor jump on toggle.
  // No "role" terminology: the floor/fit panes show the plain effective number
  // (agent default when no explicit override is set).
  const fitText = run.minFit === undefined ? (ap ? String(ap.minFit) : "?") : String(run.minFit);
  const estimateCost = preview.estimate
    ? fmtMoney(
        ((preview.estimate as { inputTokens: number }).inputTokens * (preview.model?.pricing.input ?? 0) +
          (preview.estimate as { outputTokens: number }).outputTokens * (preview.model?.pricing.output ?? 0)) /
          1_000_000,
      )
    : "?";
  const fitScore = preview.fit;
  const fitTone = fitScore === undefined ? D : fitScore >= 7.5 ? G : fitScore >= 6 ? Y : RED;
  const costTone = preview.model?.free && run.tier === "local" ? G : RED;
  const modelIdentity = preview.error
    ? command("m", "Model", preview.error, RED)
    : command("m", "Model", preview.model?.key ?? "?", C);
  const fitPart = fitScore === undefined ? "" : `${D}fit${R} ${fitTone}${fitScore.toFixed(2)}${R}`;
  const costPart = `${D}cost${R} ${costTone}${estimateCost}${R}`;
  const detailParts = preview.model
    ? [
        `${D}${preview.model.kind}${R}`,
        `${D}ctx${R} ${C}${fmtContext(preview.model.context)}${R}`,
        ...(preview.model.pricing.input > 0
          ? [`${D}in${R} ${Y}$${preview.model.pricing.input}/M${R}`]
          : []),
        ...(preview.model.pricing.output > 0
          ? [`${D}out${R} ${Y}$${preview.model.pricing.output}/M${R}`]
          : []),
      ]
    : [];
  const modelInfo = preview.error
    ? ` ${modelIdentity}`
    : [
        ` ${[modelIdentity, fitPart, costPart, ...detailParts].filter(Boolean).join("  ")}`,
        ` ${[modelIdentity, fitPart, costPart].filter(Boolean).join("  ")}`,
        ` ${modelIdentity}`,
      ].find((line) => visible(line) <= cols) ?? ` ${modelIdentity}`;
  const floorsText = (() => {
    if (!ap) return "floors unavailable";
    if (run.floors === "off") return "off";
    return run.floors;
  })();
  const tierTone = run.tier === "paid" ? G : BL;
  const tierLabel = run.tier === "paid" ? "Paid" : run.tier === "free" ? "Free" : "Local";
  const tier2Label = run.tier2 === "none" ? "None" : run.tier2 === "paid" ? "Paid" : run.tier2 === "free" ? "Free" : "Local";
  const tier2Tone = run.tier2 === "none" ? D : tierTone;
  const minimumsText = trunc(
    `${D}${command("f", "fit", fitText, C)}  ${command("F", "floors", floorsText, M)}  ${command("t", "tier", tierLabel, tierTone)}  ${command("T", "tier2", tier2Label, tier2Tone)}${R}`,
    Math.max(10, cols - 1),
  );
  const minimumsInfo = ` ${" ".repeat(Math.max(0, cols - visible(minimumsText) - 1))}${minimumsText}`;

  // The resolved agent prompt is context too: every line the run will
  // send, listed read-only. Fixed rows are always in context and cannot
  // be switched off, mirroring the core-tool rows.
  const promptItems: ContextPanelItem[] = resolvedAgent.prompt
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .map((line, index) => ({
      text: line,
      chars: line.length,
      exists: true,
      key: `prompt:${index}`,
      fixed: true,
      counted: false,
    }));
  const externalScan = getExternalMounts(repoRoot);
  const externalItems: ContextPanelItem[] = externalScan.mounts.map((mount) => ({
    text: `${mount.name} · ${mount.description ?? ""}`,
    chars: capFor(mount.source, Number.MAX_SAFE_INTEGER),
    exists: true,
    key: `external:${mount.name}`,
    available: true,
    counted: false,
  }));
  // Empty and invalid configs are the common "nothing shows up" case. Name
  // the file and the schema instead of rendering an empty section.
  if (externalItems.length === 0) {
    externalItems.push({
      text: `No mounts — add mounts.toml with [[mount]] name/source`,
      chars: 0,
      exists: false,
      key: "external-empty",
      available: false,
      counted: false,
    });
  }
  for (const [index, warning] of externalScan.warnings.entries()) {
    externalItems.push({
      text: `! ${warning}`,
      chars: 0,
      exists: false,
      key: `external-warning:${index}`,
      available: false,
      counted: false,
    });
  }
  const sections = [
    { label: "Issues", tone: contextTone("issue"), sectionKey: "section:issues", items: issuesSectionItems },
    { label: "Docs", tone: contextTone("docs"), sectionKey: "section:docs", items: docItems },
    { label: "References", tone: contextTone("reference"), sectionKey: "section:references", items: referenceItems },
    { label: "Files", tone: C, sectionKey: "section:files", items: fileItems },
    { label: "External", tone: contextTone("external"), sectionKey: "section:external", items: externalItems },
    { label: "Skills", tone: contextTone("skill"), sectionKey: "section:skills", items: skillItems },
    { label: "Agent Prompt", tone: W, sectionKey: "section:prompt", items: promptItems },
    { label: "Tools", tone: contextTone("tool"), sectionKey: "section:tools", items: toolItems },
    { label: "Scripts", tone: contextTone("script"), sectionKey: "section:scripts", items: scriptItems },
  ];
  if (contextTab >= sections.length) contextTab = 0;
  const isIncludedAvailable = (item: unknown): boolean => {
    const row = item as ContextPanelItem;
    return (
      row.available === true &&
      (row.key.startsWith("file:") || row.key.startsWith("reference:") || row.key.startsWith("issue:") || row.key.startsWith("external:")) &&
      included.has(row.key)
    );
  };
  const isCounted = (item: unknown): boolean => {
    const row = item as ContextPanelItem;
    return row.counted !== false || isIncludedAvailable(row);
  };
  const isShownAvailable = (item: unknown): boolean => {
    const row = item as ContextPanelItem;
    return row.available === true && !isIncludedAvailable(row);
  };
  const excludedTokens = sections.reduce((sum, section) => {
    const sectionOff = excluded.has(section.sectionKey);
    return sum + section.items
      .filter((item) => {
        if (!isCounted(item)) return false;
        if ((item as { fixed?: boolean }).fixed) return false;
        return sectionOff || excluded.has(item.key);
      })
      .reduce((itemSum, item) => itemSum + tokensForChars(item.chars), 0);
  }, 0);
  const totalTokens = sections.reduce(
    (sum, section) =>
      sum +
      section.items
        .filter((item) => isCounted(item))
        .reduce((itemSum, item) => itemSum + tokensForChars(item.chars), 0),
    0,
  );
  const contextTokens = Math.max(0, totalTokens - excludedTokens) + tokensForChars(ctx.promptChars);
  const previewPolicy: any = ap;
  const modelChars = preview.model && previewPolicy
    ? contextBudget(
        preview.model.context,
        previewPolicy.expectedOutputTokens,
        preview.machine?.context.maxChars,
      ).inputChars
    : undefined;
  const usedChars = contextTokens * 4;
  const contextWarning = modelChars === undefined
    ? ""
    : usedChars >= modelChars
      ? ` ${RED}over model input budget${R}`
      : usedChars >= modelChars * 0.8
        ? ` ${Y}${Math.round((usedChars / modelChars) * 100)}% of model input budget${R}`
        : "";
  footerCtx = `${C}ctx${R} ${W}${(contextTokens / 1000).toFixed(1)}K${R}${contextWarning}`;
  // The context panel and prompt box share the same width.
  const panelWidth = Math.max(20, cols - 2);
  const panelLine = (line: string, isSelected = false, indent = false): string => {
    const body = line.startsWith(" ") ? line.slice(1) : line;
    const padded = fit(indent ? ` ${body}` : body, panelWidth);
    return ` ${isSelected ? selected(padded, true) : background(padded, PANEL_BG)}`;
  };
  const tabBar = wrapTokenList(
    sections.map((section, index) => {
      const label = excluded.has(section.sectionKey) ? `${section.label}✕` : section.label;
      return index === contextTab
        ? `${theme.sectionActiveBg}${theme.sectionActiveFg}${B} ${label} ${R}`
        : `${theme.sectionFg}${label}${R}`;
    }),
    panelWidth,
    "  ",
  ).map((line) => panelLine(line, false, true));
  const activeSection = sections[contextTab]!;
  contextSectionKey = activeSection.sectionKey;
  // `/` narrows the active tab by substring; rows keep their build order.
  const contextFilter = contextFilterRaw.trim().toLowerCase();
  const filteredItems = contextFilter
    ? activeSection.items.filter((item) => item.text.toLowerCase().includes(contextFilter))
    : activeSection.items;
  // Sort by active mode (`s`): selected keeps fixed rows pinned, then the
  // main issue, then other includes, then the rest — stable within groups.
  // Recent sorts by file mtime, newest first; rows without an mtime (fixed
  // rows, skills, tools, prompt lines) sink to the bottom so opted-in
  // content never reorders them. Selecting never re-sorts by itself.
  const shownItems = props.sortMode === "recent"
    ? [...filteredItems].sort((a, b) => ((b as ContextPanelItem).mtime ?? -1) - ((a as ContextPanelItem).mtime ?? -1))
    : props.sortMode === "selected"
      ? [...filteredItems].sort((a, b) => {
          const rank = (item: ContextPanelItem): number => {
            if ((item as { fixed?: boolean }).fixed) return 0;
            if (item.key === mainIssueKey) return 1;
            if (included.has(item.key)) return 2;
            return 3;
          };
          return rank(a) - rank(b);
        })
      : filteredItems;
  contextItemKeys = shownItems.map((item) => item.key);
  contextItemAvailable = shownItems.map(
    (item) => (item as { available?: boolean }).available === true,
  );
  // Anchor the cursor by row key: toggling include/exclude or cycling a skill
  // mode changes marks, never order, so the remembered key still resolves to
  // the same row. Fall back to the clamped index when the key is gone (a `/`
  // filter or an exclusion that hides the row).
  let anchoredIndex = contextItem;
  if (contextItemKey !== null) {
    const keyIndex = shownItems.findIndex((item) => item.key === contextItemKey);
    if (keyIndex >= 0) anchoredIndex = keyIndex;
  }
  contextItem = Math.min(Math.max(0, anchoredIndex), Math.max(0, shownItems.length - 1));
  const sectionOff = excluded.has(activeSection.sectionKey);
  // Rows render in stable build order; state (kept vs available) is shown by
  // marks and counts only, never by regrouping.
  const keptItems = shownItems.filter((item) => {
    if ((item as { fixed?: boolean }).fixed) return true;
    if (isShownAvailable(item)) return false;
    return !sectionOff && !excluded.has(item.key);
  });
  const sectionTokens = keptItems
    .filter((item) => isCounted(item))
    .reduce((sum, item) => sum + tokensForChars(item.chars), 0);
  const keptLabel = shownItems.length > 0 ? ` · ${keptItems.length}/${shownItems.length} kept` : "";
  const availableLabel = shownItems.some((item) => isShownAvailable(item))
    ? ` · ${shownItems.filter((item) => isShownAvailable(item)).length} available`
    : "";
  const sectionHeader = panelLine(
    `${B}${activeSection.tone}${activeSection.label}${R} ${D}·${R} ${C}${fmtTokens(sectionTokens)}${R}` +
      `${D} tok${keptLabel}${availableLabel}${R}`,
    false,
    true,
  );
  const issueHint = activeSection.sectionKey === "section:issues"
    ? panelLine(` ${D}${issueOutcome}${R}`, false, true)
    : "";
  const itemRoom = Math.max(1, Math.floor(bodyH * 0.28));
  const itemStart = Math.max(
    0,
    Math.min(contextItem - Math.floor(itemRoom / 2), Math.max(0, shownItems.length - itemRoom)),
  );
  const visibleItems = shownItems.slice(itemStart, itemStart + itemRoom);
  const itemLines: string[] = [];
  if (itemStart > 0) itemLines.push(panelLine(`  ${D}… ${itemStart} above${R}`));
  for (let offset = 0; offset < visibleItems.length; offset++) {
    const item = visibleItems[offset]!;
    const index = itemStart + offset;
    const fixed = (item as { fixed?: boolean }).fixed === true;
    const available = isShownAvailable(item);
    const isExcluded = !fixed && !available && (sectionOff || excluded.has(item.key));
    // Reference keeps (any included non-main issue) get a purple check so
    // they read apart from the green main keep. Applies in both modes, so
    // switching modes never recolors a selection.
    const isReferenceKeep =
      activeSection.sectionKey === "section:issues" &&
      item.key !== mainIssueKey &&
      included.has(item.key);
    // Fixed rows (agent prompt lines, core tools) are always sent and cannot
    // be toggled: the neutral dim dot reads as static text, not a checkbox.
    const mark = fixed
      ? `${D}·${R}`
      : isExcluded
        ? `${RED}✕${R}`
        : available
          ? `${D}·${R}`
          : isReferenceKeep
            ? `${PURPLE_FG}✓${R}`
            : item.exists
              ? `${G}✓${R}`
              : `${Y}?${R}`;
    // Prompt lines carry no token count: they are counted:false and their
    // chars feed the section header total, not a per-row column.
    const showCount = !fixed || item.key.startsWith("core-tool:");
    const count = showCount
      ? `${D}${fmtTokens(tokensForChars(item.chars))}${available ? " avail" : ""}${R}`
      : "";
    const line = `  ${mark} ${W}${trunc(item.text, Math.max(12, cols - 30))}${R}${count ? ` ${count}` : ""}`;
    itemLines.push(panelLine(line, index === contextItem));
  }
  const remainingItems = shownItems.length - (itemStart + visibleItems.length);
  if (remainingItems > 0) itemLines.push(panelLine(`  ${D}… ${remainingItems} more${R}`));
  if (contextFiltering || contextFilter) {
    itemLines.push(panelLine(`  ${D}filter: ${contextFilter || "(type)"}${contextFiltering ? "▌" : ""}${R}`));
  }
  const compact = (key: string, label: string, tone: string): string =>
    `${B}${tone}${key}${R} ${D}${label}${R}`;
  // Advertise space only on tabs where the handler actually acts. Skills
  // cycles include→on-demand→exclude; Issues/Files/References toggle include
  // (their rows carry `available` the handler recognizes). Tools and Agent
  // Prompt rows are fixed, and Scripts rows use prefixes space ignores,
  // so none of those advertise a toggle.
  const sectionKey = activeSection.sectionKey;
  const togglesInclude = ["section:issues", "section:docs", "section:files", "section:references", "section:external"].includes(sectionKey);
  const spaceCommand = sectionKey === "section:skills"
    ? `${B}${G}space${R} ${D}include→on-demand→exclude${R}`
    : togglesInclude
      ? `${B}${G}space${R} ${G}✓${R}${D}/${R}${RED}✕${R}`
      : "";
  const modeCommand = sectionKey === "section:issues"
    ? command("r", "Mode", issueMode === "primary" ? "primary" : "reference", C)
    : "";
  const sortCommand = command("s", "Sort", props.sortMode, C);
  const contextCommands = panelLine(
    joinCommands([
      compact("h/l", "tabs", Y),
      compact("j/k", "sel", M),
      compact("/", "filter", BL),
      spaceCommand,
      modeCommand,
      sortCommand,
    ]),
    false,
    true,
  );
  const summary = [
    modelInfo,
    minimumsInfo,
    "",
    ...tabBar,
    panelLine(""),
    sectionHeader,
    ...(issueHint ? [issueHint] : []),
    ...(itemLines.length ? itemLines : [panelLine(`  ${D}none${R}`)]),
  ];
  if (ctx.warnings.length > 0) summary.push(` ${Y}${ctx.warnings[0]}${R}`);

  const boxWidth = panelWidth;
  const inner = Math.max(12, boxWidth - 2);
  const promptText = run.prompt || (insert ? "" : run.item ? "Press :! to run the issue" : "Press p to type the task");
  // Splice the cursor block at the caret column before wrapping so it lands
  // on the caret's wrapped line; at end of text it still guards a trailing space.
  const promptLines = wrapText(run.prompt || insert ? withCursor(promptText, cursor) : promptText, Math.max(8, inner - 3));
  const promptActions = insert
    ? joinCommands([
        command("Esc", "Done", undefined, Y),
        command("Enter", "Newline", undefined, G),
        command("Backspace", "Delete", undefined, M),
      ])
    : joinCommands([
        command("p", "Prompt", undefined, M),
        run.prompt.trim() || run.item ? commandBadge("Start", ":!", START_BG, WHITE) : "",
      ]);
  const agentControls = insert
    ? ""
    : joinCommands([
        command("a", "Agent", displayAgent, agentTone(run.agent)),
        command("g", "Ambiguity", run.ambiguity, M),
      ]);
  const runControls = insert
    ? promptActions
    : joinCommands([
        promptActions,
      ]);
  const promptHint =
    !agentControls && !runControls
      ? ""
      : ` ${agentControls}${" ".repeat(Math.max(1, boxWidth - visible(agentControls) - visible(runControls) - 1))}${runControls}`;
  // The prompt box owns half the window body, sized from the window itself —
  // never from the text in it. The context summary above yields instead (the
  // screen clips it to whatever room the box leaves), so a long brief is
  // readable at any window height and width. The box scrolls past half.
  const promptHeight = Math.max(3, Math.floor(bodyH * 0.5));
  // Keep the caret line visible: when it moves above the window bottom,
  // scroll the window up with it (tail-pin otherwise).
  let promptTop = Math.max(0, promptLines.length - promptHeight);
  const caretLine = promptLines.findIndex((line) => line.includes("▌"));
  if (caretLine >= 0) promptTop = Math.max(0, Math.min(caretLine, promptLines.length - promptHeight));
  const shownPrompt = promptLines.slice(promptTop, promptTop + promptHeight);
  const promptBox = [
    ` ${D}┌${"─".repeat(inner)}┐${R}`,
    ...shownPrompt.map((line) => ` ${D}│${R} ${W}${fit(line, inner - 2)}${R} ${D}│${R}`),
    ...Array.from({ length: Math.max(0, promptHeight - shownPrompt.length) }, () => ` ${D}│${R} ${" ".repeat(inner - 2)} ${D}│${R}`),
    ` ${D}└${"─".repeat(inner)}┘${R}`,
  ];

  if (modelPickActive) {
    const list = modelEntries;
    const availability = loadAvailability(props.home);
    const total = list.length + 1;
    if (modelPickSel >= total) modelPickSel = Math.max(0, total - 1);
    const autoLine = ` ${run.model === undefined ? `${C}▸` : " "} ${G}Auto${R} ${D}let the selector choose${R}`;
    const entries: string[] = [selected(autoLine, modelPickSel === 0)];
    for (let i = 0; i < list.length; i++) {
      const entry = list[i]!;
      const row = entry.row;
      const chosen = row.key === run.model;
      const free = row.free && run.tier === "local" ? ` ${G}FREE${R}` : "";
      const status = entry.eligible ? `${G}✓${R}` : `${RED}✕${R}`;
      const reason = entry.eligible ? "" : ` ${D}${modelReasonText(entry, availability)}${R}`;
      const line = ` ${chosen ? `${C}▸` : " "} ${status} ${C}${row.key}${R} ${D}fit ${entry.fit.toFixed(2)}${R}${modelPriceText(row)}${free}${reason}`;
      entries.push(selected(line, modelPickSel === i + 1));
    }
    const eligibleCount = list.filter((entry) => entry.eligible).length;
    const reasonCounts = new Map<string, number>();
    for (const entry of list) {
      if (entry.eligible) continue;
      const reason = entry.reason ?? "ineligible";
      reasonCounts.set(reason, (reasonCounts.get(reason) ?? 0) + 1);
    }
    const reasonSummary = [...reasonCounts.entries()]
      .sort(
        (a, b) =>
          modelReasonRank(a[0]) - modelReasonRank(b[0]) ||
          b[1] - a[1] ||
          a[0].localeCompare(b[0]),
      )
      .slice(0, 4)
      .map(([reason, count]) => `${modelReasonLabel(reason)} ${count}`)
      .join(" · ");
    const summaryText =
      `${eligibleCount} eligible · ${list.length - eligibleCount} ineligible` +
      (reasonSummary ? ` · ${reasonSummary}` : "");
    const selectedEntry = modelPickSel > 0 ? list[modelPickSel - 1] : undefined;
    const selectedHint = selectedEntry && !selectedEntry.eligible
      ? ` ${RED}${selectedEntry.row.key}: ${modelReasonText(selectedEntry, availability)}${R}`
      : "";
    const visible = Math.max(1, bodyH - 6);
    const start = Math.max(0, Math.min(modelPickSel - Math.floor(visible / 2), Math.max(0, total - visible)));
    const picker: string[] = [
      ` ${command("Esc", "Back", undefined, GR)}  ${B}${W}Select model${R} ${D}(type to filter; Tab sorts ${modelSort === "price" ? "price" : "fit"}; Enter selects)${R}`,
      ` ${D}${summaryText}${R}`,
      "",
      ...entries.slice(start, start + visible),
      ...(list.length === 0 ? [` ${D}No configured models match this filter.${R}`] : []),
      ...(selectedHint ? [selectedHint] : []),
      "",
      ` ${D}filter: ${modelText || "(all)"}${R}`,
    ];
    body = clipLines(picker.slice(0, bodyH), bodyH);
    actions = joinCommands([
      command("Enter", "Select", undefined, G),
      command("j/k", "Move", undefined, M),
      command("Tab", `Sort: ${modelSort}`, undefined, Y),
      command("Esc", "Close", undefined, GR),
    ]);
    secondary =
      `${D}${list.length} model(s) · ✓ eligible · ✕ ineligible` +
      `${modelText ? ` · “${modelText}”` : ""}${R}` +
      `${toast ? ` · ${Y}${toast}${R}` : ""}`;
  } else if (itemPickActive) {
    const list = issueList;
    if (itemPickSel >= list.length) itemPickSel = Math.max(0, list.length - 1);
    const picker: string[] = [` ${command("Esc", "Back", undefined, GR)}  ${B}${W}Link an issue${R} ${D}(type to filter; Enter selects)${R}`, ""];
    for (let i = 0; i < list.length; i++) {
      const item = list[i]!;
      const isSelected = run.item === item.slug;
      const line = ` ${isSelected ? C + "▸" : " "} ${C}${item.slug}${R} ${D}[${item.status}]${R} ${W}${trunc(singleLine(item.prompt) || "(no prompt)", Math.max(12, cols - item.slug.length - 24))}${R}`;
      picker.push(selected(line, i === itemPickSel));
    }
    picker.push("", ` ${D}filter: ${issueText || "(all)"}${R}`);
    body = clipLines(picker.slice(0, bodyH), bodyH);
    actions = joinCommands([
      command("Enter", "Select", undefined, G),
      command("j/k", "Move", undefined, M),
      command("Esc", "Close", undefined, GR),
    ]);
    secondary = `${D}${list.length} issue(s)${issueText ? ` · “${issueText}”` : ""}${R}`;
  } else {
    // Context and inherited sources stay above; the composer is pinned to
    // the bottom of the body so it sits directly above the key-command row.
    bottomAlign = {
      above: summary,
      block: [
        contextCommands,
        ...promptBox,
        ...(promptHint ? [promptHint] : []),
        "",
      ],
      filler: panelLine(""),
    };
    // Agent, verify, worktree, and ambiguity controls sit left-aligned
    // beside the prompt; Prompt/Start stay right-aligned. Tier moved to
    // the top fit line. The bottom footer has no command row.
    actions = " ";
    secondaryStyled = true;
    if (props.confirm) secondary = `${Y}discard unsaved prompt? y to discard and exit, esc to stay${R}`;
    else secondary = toast ? `${D}· ${Y}${toast}${R}` : "";
  }

  return {
    body,
    actions,
    secondary,
    secondaryStyled,
    bottomAlign,
    footerMapTokens,
    footerBandTone,
    footerCtx,
    contextTab,
    contextSectionKey,
    contextItemKeys,
    contextItemAvailable,
    contextItem,
    contextItemKey: shownItems.length > 0 ? shownItems[contextItem]!.key : null,
    modelPickSel,
    itemPickSel,
  };
}
