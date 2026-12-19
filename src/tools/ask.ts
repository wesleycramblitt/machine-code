/**
 * machine_code — the `ask` tool: request user input mid-run.
 *
 * The seventh core tool. Suspending is a harness-owned state transition, not
 * model output: the tool records `question` events, flips the run to
 * `awaiting_input`, checkpoints the transcript, and waits on the run's inbox
 * for answers. `machine_code respond` (or the TUI) appends them; the tool
 * returns the answers as its result in the SAME run.
 *
 * One call may carry several questions plus the plan they refer to. Each
 * question is its own event (shared askId), so the human tabs through them
 * and answers all at once while reading the plan in the same screen.
 *
 * A pending question survives process death: the suspension checkpoint plus
 * the inbox answer let a resumed run reconstruct the exact tool result.
 */
import { Type, type Static } from "typebox";
import type { AgentTool, AgentToolResult } from "@earendil-works/pi-agent-core";
import { waitForAnswer } from "../state/question.js";
import type { RunRecorder } from "../state/runs.js";

export interface AskContext {
  runDir: string;
  recorder: RunRecorder;
  /** Called before waiting so the pending ask is durably checkpointed. */
  suspend?: () => void;
  /** The run's current plan, shown when the model does not pass one. */
  currentPlan?: () => string | null;
  /** Text of the model's latest assistant message, the last-resort context
   *  when neither an explicit plan nor a run plan exists. */
  lastMessageText?: () => string | null;
  /** Resolved planning policy (plan | ambiguous | autonomous). */
  policy?: string;
  /** True once this run's plan has been approved by the human. */
  planApproved?: () => boolean;
  /** Unlock mutating tools after the human approves the presented plan. */
  approvePlan?: (plan: string) => void;
}

/** Plan text is context for the human, not a transcript: cap it so one ask
 *  cannot balloon the event log. */
const PLAN_MAX_CHARS = 20_000;

const AskQuestionParams = Type.Object({
  question: Type.String({ description: "One clarification needed from the user." }),
  header: Type.Optional(Type.String({ description: "Short tab label (2-4 words), e.g. \"Tax rounding\"." })),
  options: Type.Optional(Type.Array(Type.String(), { description: "Optional answer choices for this question." })),
  why: Type.Optional(Type.String({ description: "Why this decision blocks or changes the work." })),
});

const AskParams = Type.Object({
  question: Type.Optional(Type.String({ description: "Legacy single-question form. Omit when using questions." })),
  options: Type.Optional(Type.Array(Type.String(), { description: "Options for the single-question form." })),
  why: Type.Optional(Type.String({ description: "Why the single question blocks progress." })),
  questions: Type.Optional(
    Type.Array(AskQuestionParams, {
      description:
        "Several questions asked in ONE call. The user tabs through them and answers all at once. Prefer this over repeated single asks.",
    }),
  ),
  plan: Type.Optional(
    Type.String({
      description:
        "The detailed plan the questions refer to. Shown to the user while answering, so each question can stay short. Defaults to the run's current plan plus your latest analysis.",
    }),
  ),
});

type AskParamsValue = Static<typeof AskParams>;

interface ResolvedQuestion {
  text: string;
  header?: string;
  options?: string[];
  why?: string;
  /** Harness-added final question that unlocks mutating tools when approved. */
  approval?: boolean;
}

function ok(text: string): AgentToolResult<undefined> {
  return { content: [{ type: "text", text }], details: undefined };
}

function fail(text: string): AgentToolResult<undefined> {
  return { content: [{ type: "text", text }], details: undefined, isError: true };
}

/** Legacy and batched forms in one list; batched wins when both are present. */
function resolveQuestions(params: AskParamsValue): ResolvedQuestion[] {
  const batch = (params.questions ?? [])
    .filter((q) => q && typeof q.question === "string" && q.question.trim().length > 0)
    .map((q) => ({
      text: q.question.trim(),
      ...(q.header?.trim() ? { header: q.header.trim() } : {}),
      ...(q.options && q.options.length > 0 ? { options: q.options } : {}),
      ...(q.why?.trim() ? { why: q.why.trim() } : {}),
    }));
  if (batch.length > 0) return batch;
  if (typeof params.question === "string" && params.question.trim().length > 0) {
    return [
      {
        text: params.question.trim(),
        ...(params.options && params.options.length > 0 ? { options: params.options } : {}),
        ...(params.why?.trim() ? { why: params.why.trim() } : {}),
      },
    ];
  }
  return [];
}

function flatten(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

export function askTool(ctx: AskContext): AgentTool<typeof AskParams> {
  const planMode = ctx.policy === "plan";
  return {
    name: "ask",
    label: "ask",
    description:
      "Ask the user one or more questions and WAIT for every answer. " +
      (planMode
        ? "PLAN MODE: before implementing, attach the complete plan in `plan` and put every open question in one `questions` call; implement only after the plan is approved. "
        : "") +
      "Use when unresolved ambiguity materially affects the work. " +
      "The run enters awaiting_input until the user responds; do not use this for questions you can resolve yourself.",
    parameters: AskParams,
    async execute(_toolCallId, params, signal) {
      const questions = resolveQuestions(params);
      const suppliedPlan = typeof params.plan === "string" ? params.plan.trim() : "";
      const planFor = (): string => {
        if (suppliedPlan) return suppliedPlan;
        // No explicit plan: show the run plan AND the analysis just written,
        // because the checklist alone is often too thin to answer from.
        const parts: string[] = [];
        const runPlan = ctx.currentPlan?.()?.trim();
        if (runPlan) parts.push(runPlan);
        const message = ctx.lastMessageText?.()?.trim();
        if (message && message !== runPlan) parts.push(message);
        return parts.join("\n\n");
      };
      const plan = planFor().slice(0, PLAN_MAX_CHARS);
      // In plan mode the human must accept the plan before any mutation. The
      // harness owns the approval question so the gate cannot be skipped or
      // reworded by the model; once approved, later asks skip it.
      const approval: ResolvedQuestion | null =
        planMode && plan.length > 0 && !ctx.planApproved?.()
          ? {
              text: "Approve this plan?",
              header: "Approve",
              options: ["Approve", "Revise"],
              why: "Mutating tools stay blocked until the plan is approved.",
              approval: true,
            }
          : null;
      const allQuestions = approval ? [...questions, approval] : questions;
      if (allQuestions.length === 0) {
        return fail("ask needs at least one question (question, or a non-empty questions list)");
      }
      const askId = crypto.randomUUID();
      const batched = allQuestions.length > 1;
      const pending = allQuestions.map((q, index) => ({
        ...q,
        questionId: crypto.randomUUID(),
        index,
      }));

      ctx.recorder.setStatus("awaiting_input", "ask");
      for (const q of pending) {
        ctx.recorder.event("question", {
          questionId: q.questionId,
          // A single question keeps the legacy event shape; a batch groups
          // its questions so the answer screen can tab through them.
          ...(batched ? { askId, index: q.index, total: pending.length } : {}),
          ...(q.header ? { header: q.header } : {}),
          text: q.text,
          ...(q.options ? { options: q.options } : {}),
          ...(q.why ? { why: q.why } : {}),
          ...(q.approval ? { approval: true } : {}),
          ...(plan ? { plan } : {}),
        });
      }
      try {
        ctx.suspend?.();
        const answers = await Promise.all(
          pending.map((q) => waitForAnswer(ctx.runDir, q.questionId, signal)),
        );
        for (const [index, answer] of answers.entries()) {
          ctx.recorder.event("answer", {
            questionId: pending[index]!.questionId,
            text: answer.text,
            source: answer.source,
          });
        }
        ctx.recorder.setStatus("running", "answer_received");
        // Only an explicit affirmative answer to the harness-owned question
        // unlocks mutations; "Revise" or free text leaves the gate closed.
        const approvalIndex = pending.findIndex((q) => q.approval === true);
        const approved =
          approvalIndex >= 0 && /^approve\b/i.test(answers[approvalIndex]!.text.trim());
        if (approved) ctx.approvePlan?.(plan);
        const gateNote =
          approvalIndex >= 0
            ? approved
              ? "Plan approved: mutating tools are unlocked; implement the plan."
              : "Plan not approved: mutating tools stay blocked. Revise the plan and ask again."
            : planMode && !ctx.planApproved?.()
              ? "No plan was attached, so no approval was recorded; mutating tools stay blocked until a plan is approved."
              : "";
        if (!batched) return ok([answers[0]!.text, gateNote].filter(Boolean).join("\n\n"));
        // Numbered Q/A pairs: the model sees which answer belongs to which
        // question, and the improvement/architect roles can quote them later.
        const lines: string[] = [];
        for (const [index, answer] of answers.entries()) {
          lines.push(`Q${index + 1}: ${flatten(pending[index]!.text)}`);
          lines.push(`A${index + 1}: ${answer.text.trim() || "(no answer)"}`);
        }
        if (gateNote) lines.push("", gateNote);
        return ok(lines.join("\n"));
      } catch (error) {
        return fail(`awaiting input ended: ${(error as Error).message}`);
      }
    },
  };
}
