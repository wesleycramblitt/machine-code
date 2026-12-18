/**
 * machine_code — answer screen keys.
 *
 * Same interaction as the other pages: h/l switch question tabs, j/k scroll
 * the question and plan, p enters the answer prompt, Esc leaves it, and :!
 * submits. Insert mode owns every printable key, so h/l/j/k are letters while
 * typing. Enter never submits: an incomplete batch is refused and the screen
 * jumps to the first blank question. Answers append to the run inbox, one per
 * question; the run picks them up without replaying the transcript.
 */
import { appendInbox } from "../../state/question.js";
import { printable } from "../format.js";
import type { TuiState } from "../state.js";
import type { KeyServices } from "./keys.js";

function resetAnswer(s: TuiState): void {
  s.answerText = "";
  s.answerQuestionId = "";
  s.answerOptions = [];
  s.answerQuestions = [];
  s.answerTexts = [];
  s.answerIndex = 0;
  s.answerPlan = "";
  s.answerInsert = false;
  s.answerColon = false;
  s.answerScroll = 0;
  s.screen = "run";
}

function loadQuestion(s: TuiState, index: number): void {
  const count = s.answerQuestions.length;
  if (count === 0) return;
  s.answerIndex = ((index % count) + count) % count;
  const q = s.answerQuestions[s.answerIndex]!;
  s.answerQuestionId = q.questionId;
  s.answerOptions = q.options;
  s.answerText = s.answerTexts[s.answerIndex] ?? "";
  // Each tab starts at the top: the question comes before the plan.
  s.answerScroll = 0;
}

function scroll(s: TuiState, ctx: KeyServices, delta: number): void {
  s.answerScroll = Math.max(0, s.answerScroll + delta);
  ctx.draw();
}

/** :! — refuse an incomplete batch, otherwise write every answer. */
function submitAnswers(s: TuiState, ctx: KeyServices): void {
  s.answerTexts[s.answerIndex] = s.answerText;
  const missing = s.answerQuestions.findIndex((_, index) => !(s.answerTexts[index] ?? "").trim());
  if (missing >= 0) {
    ctx.notify(
      s.answerQuestions.length > 1
        ? `answer question ${missing + 1} first (${missing + 1}/${s.answerQuestions.length})`
        : "type an answer first",
    );
    loadQuestion(s, missing);
    return;
  }
  if (s.answerQuestions.length > 0 && s.selectedRunId) {
    const detail = ctx.runDetailData();
    if (detail) {
      try {
        for (const [index, q] of s.answerQuestions.entries()) {
          appendInbox(detail.dir, {
            questionId: q.questionId,
            kind: "answer",
            text: s.answerTexts[index]!.trim(),
            source: "tui",
          });
        }
        ctx.notify(
          s.answerQuestions.length === 1
            ? "answer recorded"
            : `${s.answerQuestions.length} answers recorded`,
        );
      } catch { ctx.notify("could not record answer"); }
    }
  }
  resetAnswer(s);
}

export function handleAnswerKeys(s: TuiState, ctx: KeyServices, data: string): boolean {
  // Typing mode owns every key except Esc: h/l/j/k are letters here.
  if (s.answerInsert) {
    if (data === "\x1b") { s.answerInsert = false; ctx.draw(); return true; }
    if (data === "\r" || data === "\n") data = "\n";
    if (data === "\x7f" || data === "\b") { s.answerText = s.answerText.slice(0, -1); ctx.draw(); return true; }
    if (!data.startsWith("\x1b")) { s.answerText += printable(data); ctx.draw(); return true; }
    ctx.draw();
    return true;
  }

  // Colon command: the next key decides, anything else cancels.
  if (s.answerColon) {
    s.answerColon = false;
    if (data === "!") submitAnswers(s, ctx);
    ctx.draw();
    return true;
  }

  if (data === ":") { s.answerColon = true; ctx.draw(); return true; }
  if (data === "p") { s.answerInsert = true; ctx.draw(); return true; }
  if (data === "h" || data === "\x1b[D") {
    s.answerTexts[s.answerIndex] = s.answerText;
    loadQuestion(s, s.answerIndex - 1);
    ctx.draw();
    return true;
  }
  if (data === "l" || data === "\x1b[C") {
    s.answerTexts[s.answerIndex] = s.answerText;
    loadQuestion(s, s.answerIndex + 1);
    ctx.draw();
    return true;
  }
  if (data === "j" || data === "\x1b[B") { scroll(s, ctx, 1); return true; }
  if (data === "k" || data === "\x1b[A") { scroll(s, ctx, -1); return true; }
  if (/^[1-9]$/.test(data) && s.answerOptions.length > 0 && s.answerText.length === 0) {
    const option = s.answerOptions[Number(data) - 1];
    if (option) { s.answerText = option; ctx.draw(); return true; }
  }
  if (data === "\x1b") { resetAnswer(s); ctx.draw(); return true; }
  ctx.draw();
  return true;
}
