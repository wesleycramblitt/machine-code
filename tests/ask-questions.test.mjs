/**
 * Ask tool batching tests: one call carries several questions plus the plan,
 * the human answers them all, and the run gets one result naming each pair.
 *
 * No network or provider calls. Run with: npm test
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { askTool } from "../dist/tools/ask.js";
import { writeTool } from "../dist/tools/index.js";
import { appendInbox, pendingQuestions, readInbox } from "../dist/state/question.js";
import { AMBIGUITY_MODES, askEnabled, normalizeAmbiguity } from "../dist/agents/config.js";
import { handleAnswerKeys } from "../dist/tui/screens/answer-keys.js";

function fakeRecorder() {
  const events = [];
  return {
    events,
    event(type, data) {
      events.push({ type, ...data });
    },
    setStatus() {},
  };
}

async function waitForQuestions(recorder, count) {
  for (;;) {
    const questions = recorder.events.filter((event) => event.type === "question");
    if (questions.length >= count) return questions;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe("ask tool batching", () => {
  it("records one event per question with the shared plan and returns every answer", async () => {
    const runDir = mkdtempSync(join(tmpdir(), "mc-ask-"));
    try {
      const recorder = fakeRecorder();
      const approved = [];
      const tool = askTool({
        runDir,
        recorder,
        suspend() {},
        policy: "plan",
        approvePlan: (plan) => approved.push(plan),
        planApproved: () => approved.length > 0,
      });
      const pending = tool.execute(
        "call-1",
        {
          plan: "1. Pin inspected change files\n2. Retain issue:list",
          questions: [
            { question: "Pin change files?", header: "Pin", options: ["Yes", "No"] },
            { question: "Retain issue:list?", header: "Retention" },
          ],
        },
        undefined,
      );
      const questions = await waitForQuestions(recorder, 3);
      assert.equal(questions[0].askId, questions[1].askId);
      assert.equal(questions[0].total, 3);
      assert.equal(questions[0].plan, "1. Pin inspected change files\n2. Retain issue:list");
      assert.deepEqual(questions.map((q) => q.index), [0, 1, 2]);
      // The harness owns the last question: the approval that unlocks mutations.
      assert.equal(questions[2].approval, true);
      assert.deepEqual(questions[2].options, ["Approve", "Revise"]);
      for (const [index, question] of questions.entries()) {
        appendInbox(runDir, {
          questionId: question.questionId,
          kind: "answer",
          text: index === 0 ? "Yes" : index === 1 ? "Keep it" : "Approve",
          source: "test",
        });
      }
      const result = await pending;
      const text = result.content[0].text;
      assert.match(text, /Q1: Pin change files\?/);
      assert.match(text, /A1: Yes/);
      assert.match(text, /Q2: Retain issue:list\?/);
      assert.match(text, /A2: Keep it/);
      assert.match(text, /Plan approved/);
      assert.deepEqual(approved, ["1. Pin inspected change files\n2. Retain issue:list"]);
      assert.equal(recorder.events.filter((event) => event.type === "answer").length, 3);
    } finally {
      rmSync(runDir, { recursive: true, force: true });
    }
  });

  it("does not unlock mutations when the plan is revised", async () => {
    const runDir = mkdtempSync(join(tmpdir(), "mc-ask-"));
    try {
      const recorder = fakeRecorder();
      const approved = [];
      const tool = askTool({
        runDir,
        recorder,
        suspend() {},
        policy: "plan",
        approvePlan: (plan) => approved.push(plan),
        planApproved: () => false,
      });
      const pending = tool.execute("call-revise", { plan: "Do the thing", question: "Proceed?" }, undefined);
      const questions = await waitForQuestions(recorder, 2);
      for (const [index, question] of questions.entries()) {
        appendInbox(runDir, {
          questionId: question.questionId,
          kind: "answer",
          text: index === 0 ? "yes" : "Revise: split step 2",
          source: "test",
        });
      }
      const result = await pending;
      assert.equal(approved.length, 0);
      assert.match(result.content[0].text, /Plan not approved/);
    } finally {
      rmSync(runDir, { recursive: true, force: true });
    }
  });

  it("shows the run plan when the model passes none, and keeps the single-question result shape", async () => {
    const runDir = mkdtempSync(join(tmpdir(), "mc-ask-"));
    try {
      const recorder = fakeRecorder();
      const tool = askTool({
        runDir,
        recorder,
        suspend() {},
        currentPlan: () => "[ ] do the thing",
        lastMessageText: () => "Found the cause in loop.ts:42",
      });
      const pending = tool.execute("call-2", { question: "Proceed?" }, undefined);
      const [question] = await waitForQuestions(recorder, 1);
      assert.match(question.plan, /\[ \] do the thing/);
      assert.match(question.plan, /Found the cause in loop\.ts:42/);
      appendInbox(runDir, { questionId: question.questionId, kind: "answer", text: "go", source: "test" });
      const result = await pending;
      assert.equal(result.content[0].text, "go");
    } finally {
      rmSync(runDir, { recursive: true, force: true });
    }
  });

  it("fails without a question instead of waiting forever", async () => {
    const runDir = mkdtempSync(join(tmpdir(), "mc-ask-"));
    try {
      const tool = askTool({ runDir, recorder: fakeRecorder() });
      const result = await tool.execute("call-3", { questions: [] }, undefined);
      assert.equal(result.isError, true);
      assert.match(result.content[0].text, /at least one question/);
    } finally {
      rmSync(runDir, { recursive: true, force: true });
    }
  });
});

function answerState() {
  return {
    screen: "answer",
    selectedRunId: "run-1",
    answerQuestions: [
      { questionId: "q1", header: "One", text: "Q1?", options: ["Yes"] },
      { questionId: "q2", header: "Two", text: "Q2?", options: [] },
    ],
    answerTexts: ["Yes", ""],
    answerIndex: 1,
    answerText: "",
    answerOptions: [],
    answerPlan: "",
    answerScroll: 0,
    answerQuestionId: "q2",
  };
}

describe("answer screen validation", () => {
  it(":! with a blank answer keeps the screen open and jumps to the blank tab", () => {
    const runDir = mkdtempSync(join(tmpdir(), "mc-answer-"));
    try {
      const s = answerState();
      const notes = [];
      const ctx = { draw() {}, notify: (message) => notes.push(message), runDetailData: () => ({ dir: runDir }) };
      handleAnswerKeys(s, ctx, ":");
      assert.equal(s.answerColon, true);
      assert.equal(handleAnswerKeys(s, ctx, "!"), true);
      assert.equal(s.screen, "answer");
      assert.equal(s.answerIndex, 1);
      assert.ok(notes.some((note) => /answer question 2 first/.test(note)), notes.join("; "));
      assert.equal(existsSync(join(runDir, "inbox.jsonl")), false);
    } finally {
      rmSync(runDir, { recursive: true, force: true });
    }
  });

  it(":! submits every answer once all tabs are filled", () => {
    const runDir = mkdtempSync(join(tmpdir(), "mc-answer-"));
    try {
      const s = answerState();
      s.answerTexts = ["Yes", "No"];
      s.answerText = "No";
      const ctx = { draw() {}, notify() {}, runDetailData: () => ({ dir: runDir }) };
      handleAnswerKeys(s, ctx, ":");
      handleAnswerKeys(s, ctx, "!");
      assert.equal(s.screen, "run");
      assert.deepEqual(
        readInbox(runDir).map((entry) => [entry.questionId, entry.text]),
        [["q1", "Yes"], ["q2", "No"]],
      );
    } finally {
      rmSync(runDir, { recursive: true, force: true });
    }
  });

  it("h/l switch tabs in navigation mode, and p/Esc toggle typing", () => {
    const s = answerState();
    const ctx = { draw() {}, notify() {}, runDetailData: () => ({ dir: tmpdir() }) };
    handleAnswerKeys(s, ctx, "l");
    assert.equal(s.answerIndex, 0);
    handleAnswerKeys(s, ctx, "h");
    assert.equal(s.answerIndex, 1);
    handleAnswerKeys(s, ctx, "p");
    assert.equal(s.answerInsert, true);
    // In insert mode h/l are text, not navigation.
    handleAnswerKeys(s, ctx, "h");
    assert.equal(s.answerIndex, 1);
    assert.equal(s.answerText, "h");
    handleAnswerKeys(s, ctx, "\x1b");
    assert.equal(s.answerInsert, false);
  });
});

describe("plan gate", () => {
  it("blocks a mutating tool until the plan is approved", async () => {
    const root = mkdtempSync(join(tmpdir(), "mc-gate-"));
    try {
      const commands = new Map();
      const blocked = writeTool({ root, commands, planGate: () => "PLAN MODE: approve first" });
      const refused = await blocked.execute("w1", { path: "a.txt", content: "x" }, undefined);
      assert.equal(refused.isError, true);
      assert.match(refused.content[0].text, /approve first/);
      assert.equal(existsSync(join(root, "a.txt")), false);

      const open = writeTool({ root, commands, planGate: () => null });
      const written = await open.execute("w2", { path: "a.txt", content: "x" }, undefined);
      assert.equal(written.isError, undefined);
      assert.equal(existsSync(join(root, "a.txt")), true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("planning modes", () => {
  it("keeps only the canonical mode names", () => {
    assert.deepEqual([...AMBIGUITY_MODES], ["plan", "ambiguous", "autonomous"]);
    assert.equal(normalizeAmbiguity("plan"), "plan");
    assert.equal(normalizeAmbiguity("ambiguous"), "ambiguous");
    assert.equal(normalizeAmbiguity("autonomous"), "autonomous");
    assert.equal(normalizeAmbiguity("strict"), "ambiguous");
    assert.equal(normalizeAmbiguity("nonsense"), "ambiguous");
  });

  it("offers ask in both planning modes but never in autonomous", () => {
    assert.equal(askEnabled({ approval: "human", ambiguity: "plan" }), true);
    assert.equal(askEnabled({ approval: "human", ambiguity: "ambiguous" }), true);
    assert.equal(askEnabled({ approval: "human", ambiguity: "autonomous" }), false);
  });
});

describe("pendingQuestions", () => {
  it("returns the whole latest batch in order, and a legacy single question alone", () => {
    const questions = [
      { questionId: "a", askId: "x", index: 1, text: "second" },
      { questionId: "b", askId: "x", index: 0, text: "first" },
      { questionId: "c", askId: "y", index: 0, text: "latest" },
    ];
    assert.deepEqual(pendingQuestions(questions, []).map((q) => q.questionId), ["c"]);
    assert.deepEqual(pendingQuestions(questions, [{ questionId: "c" }]).map((q) => q.questionId), ["b", "a"]);
    const legacy = [{ questionId: "d", text: "legacy" }];
    assert.deepEqual(pendingQuestions(legacy, []).map((q) => q.questionId), ["d"]);
  });
});
