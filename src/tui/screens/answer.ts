/**
 * machine_code — answer screen (reply to a run's pending questions).
 *
 * Pure render of the plan, the question tabs, the active question's options,
 * and the answer input box. The caller resolves the pending questions and
 * submits the answers (inbox IO); this lays out the shrunken box so the
 * plan/question keep as much room as possible.
 */
import { B, C, D, G, GR, M, R, W, Y, command, fit, joinCommands, wrapText } from "../format.js";
import { scrollLines } from "../scroll.js";
import { clipLines } from "./types.js";

export interface AnswerQuestion {
  header?: string;
  text: string;
  options: string[];
  why?: string;
  /** A draft answer already exists for this tab. */
  answered?: boolean;
}

export interface AnswerProps {
  cols: number;
  bodyH: number;
  questions: AnswerQuestion[];
  active: number;
  /** Draft answers, indexed like questions. */
  texts: string[];
  /** Detailed plan attached to the ask (may be empty). */
  plan: string;
  answerText: string;
  /** Typing into the active answer (p enters, Esc leaves). */
  insert: boolean;
  /** `:` was pressed; the next key is a command. */
  colon: boolean;
  scroll: number;
}

export interface AnswerFrame {
  body: string[];
  actions: string;
  secondary: string;
  scroll: number;
}

/** Lay colored tab labels out across lines, keeping them whole. */
function tabLines(tabs: string[], width: number): string[] {
  const lines: string[] = [];
  let current = "";
  let currentVisible = 0;
  for (const tab of tabs) {
    const visible = tab.replace(/\x1b\[[0-9;]*m/g, "").length;
    const gap = current ? 2 : 0;
    if (current && currentVisible + gap + visible > width) {
      lines.push(current);
      current = tab;
      currentVisible = visible;
    } else {
      current += `${" ".repeat(gap)}${tab}`;
      currentVisible += gap + visible;
    }
  }
  if (current) lines.push(current);
  return lines;
}

export function renderAnswer(props: AnswerProps): AnswerFrame {
  const { cols, bodyH, questions, active, texts, plan, answerText, insert } = props;
  const width = Math.max(20, cols - 8);
  const top: string[] = [];
  const question = questions[active];

  if (questions.length > 1) {
    const tabs = questions.map((q, index) => {
      const label = `${index + 1} ${q.header?.trim() || `Question ${index + 1}`}`;
      if (index === active) return `${B}${C}[${label}]${R}`;
      return texts[index]?.trim()
        ? `${G}${label}${R}`
        : `${D}${label}${R}`;
    });
    for (const line of tabLines(tabs, width)) top.push(` ${line}`);
    top.push(` ${D}${active + 1}/${questions.length} · h/l switches questions · j/k scrolls${R}`);
    top.push("");
  }

  if (question) {
    wrapText(question.text, width).forEach((line, index) => {
      top.push(index === 0 ? ` ${Y}?${R} ${W}${line}${R}` : `   ${W}${line}${R}`);
    });
    if (question.why) {
      for (const line of wrapText(`why: ${question.why}`, width - 3)) top.push(`   ${D}${line}${R}`);
    }
    top.push("");
    if (question.options.length > 0) {
      top.push(` ${B}${C}Options${R}`);
      for (let i = 0; i < question.options.length && i < 9; i++) {
        const optionLines = wrapText(question.options[i]!, width - 4);
        optionLines.forEach((line, index) => {
          top.push(index === 0
            ? ` ${B}${M}${i + 1}${R} ${W}${line}${R}`
            : `   ${W}${line}${R}`);
        });
      }
      top.push("");
    }
  } else {
    top.push(` ${Y}?${R} ${W}(question text not recorded)${R}`);
    top.push("");
  }

  // The plan is reference material: it follows the question so opening the
  // screen always shows what is being asked, and scrolling reveals detail.
  if (plan.trim()) {
    top.push(` ${B}${C}Plan${R}`);
    top.push(` ${D}┌${"─".repeat(width)}┐${R}`);
    for (const raw of plan.split("\n")) {
      for (const line of wrapText(raw, width - 2)) {
        top.push(` ${D}│${R} ${W}${fit(line, width - 2)}${R} ${D}│${R}`);
      }
    }
    top.push(` ${D}└${"─".repeat(width)}┘${R}`);
    top.push("");
  }

  // Give the question/plan as much room as possible. Shrink the answer box
  // before hiding lines.
  const inputLinesFor = (height: number) => 3 + height;
  let boxHeight = Math.max(1, Math.min(8, bodyH - 6));
  let availableTop = Math.max(1, bodyH - inputLinesFor(boxHeight));
  if (top.length > availableTop) {
    const needed = bodyH - top.length - 3;
    boxHeight = Math.max(1, Math.min(boxHeight, needed));
    availableTop = Math.max(1, bodyH - inputLinesFor(boxHeight));
  }
  const wrapped = wrapText(
    answerText || (insert ? "(type the answer; Esc to leave)" : "(press p to type)"),
    width - 2,
  );
  const answerLabel =
    `Answer${questions.length > 1 ? ` (${active + 1}/${questions.length})` : ""}` +
    (insert ? " · INSERT" : "");
  const inputLines = [
    ` ${B}${C}${answerLabel}${R}`,
    ` ${D}┌${"─".repeat(width)}┐${R}`,
    ...Array.from({ length: boxHeight }, (_, i) =>
      ` ${D}│${R} ${W}${fit(wrapped[i] ?? "", width - 2)}${R} ${D}│${R}`),
    ` ${D}└${"─".repeat(width)}┘${R}`,
  ];
  const view = scrollLines(top, props.scroll, availableTop);
  const actions = props.colon
    ? joinCommands([command("!", "Submit", undefined, G), command("Esc", "Cancel", undefined, GR)])
    : insert
      ? joinCommands([
          command("Esc", "Done", undefined, Y),
          command("Enter", "Newline", undefined, G),
          command("Backspace", "Delete", undefined, M),
        ])
      : joinCommands([
          ...(questions.length > 1 ? [command("h/l", "Question", undefined, C)] : []),
          ...(top.length > availableTop ? [command("j/k", "Scroll", undefined, M)] : []),
          command("p", "Type", undefined, M),
          ...((question?.options.length ?? 0) > 0 ? [command("1-9", "Choose", undefined, M)] : []),
          command(":!", "Submit", undefined, G),
          command("Esc", "Close", undefined, GR),
        ]);
  return {
    body: clipLines([...view.lines, ...inputLines], bodyH),
    actions,
    secondary: `${D}answers are appended to the run inbox and picked up without replaying the transcript${R}`,
    scroll: view.scroll,
  };
}
