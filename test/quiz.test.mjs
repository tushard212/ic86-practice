import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "node:vm";

const context = vm.createContext({});
vm.runInContext(await readFile(new URL("../questions.js", import.meta.url), "utf8"), context);
for (const file of ["extra-group-9.js", "extra-group-10.js", "extra-group-11.js", "questions-extra.js"]) {
  vm.runInContext(await readFile(new URL(`../${file}`, import.meta.url), "utf8"), context);
}
vm.runInContext(await readFile(new URL("../quiz-core.js", import.meta.url), "utf8"), context);
const bank = context.IC86_BANK;
const core = context.IC86Quiz;
const plain = value => JSON.parse(JSON.stringify(value));
const normalize = value => value.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");

function memoryStorage() {
  const items = new Map();
  return {
    getItem: key => items.get(key) ?? null,
    setItem: (key, value) => { items.set(key, value); },
  };
}

test("all entries form eleven complete groups with resolvable answers", () => {
  core.validateBank(bank);
  assert.equal(bank.questions.length, 686);
  const ids = [];
  for (let group = 1; group <= 11; group++) {
    const questions = core.groupQuestions(bank, group);
    assert.equal(questions.length, group <= 8 ? 50 : group <= 10 ? 100 : 86);
    ids.push(...questions.map(question => question.id));
  }
  assert.equal(new Set(ids).size, 686);
  assert.equal(new Set(bank.questions.slice(400, 600).map(question => question.prompt)).size, 200);
  for (const question of bank.questions.slice(400, 600)) {
    assert.equal(question.sourcePage, null);
    assert.equal(new Set(question.options).size, 5, `Duplicate options at ${question.id}`);
  }
  for (const question of bank.questions) {
    assert.equal(normalize(question.options[question.correctIndex]), normalize(question.answer), `Answer mismatch at ${question.id}`);
    assert.ok(!/Question\d+|Correct Answer|Answer Explanation|WWW\.TOP4SURE|Your feedback is valuable/.test(question.prompt + question.options.join(" ") + question.explanation), `Layout debris at ${question.id}`);
  }
  assert.deepEqual(plain(bank.questions.filter(question => !question.explanation).map(question => question.id)), [58, 222, 253, 269, 370, 601, 604]);
});

test("misaligned labels and cross-page content stay attached to the right question", () => {
  assert.equal(bank.questions[134].options[0], "Only 1");
  assert.equal(bank.questions[134].correctIndex, 4);
  assert.match(bank.questions[144].explanation, /^To Foresee and Plan/);
  assert.equal(bank.questions[145].prompt, "What is 'Rental Value Loss' an example of ?");
  assert.match(bank.questions[145].explanation, /^Expenses of an organisation/);
  assert.match(bank.questions[269].prompt, /^There are five steps/);
  assert.equal(bank.questions[279].options[1], "Natural perils");
  assert.equal(bank.questions[384].options[1], bank.questions[384].answer);
  assert.match(bank.questions[397].prompt, /^Prospective Finite Risk Reinsurance/);
  assert.equal(bank.questions[397].correctIndex, 1);
});

test("answers survive reloading and group changes, including revised answers", () => {
  const storage = memoryStorage();
  const key = "progress";
  let state = core.persistState(storage, key, bank, latest => core.selectAnswer(bank, latest, 1, 1, 0));
  state = core.persistState(storage, key, bank, latest => core.selectAnswer(bank, latest, 10, 600, 4));
  const restored = core.readState(storage, key, bank);
  assert.equal(restored.groups[1].answers[1], 0);
  assert.equal(restored.groups[10].answers[600], 4);
  state = core.persistState(storage, key, bank, latest => core.selectAnswer(bank, latest, 1, 1, bank.questions[0].correctIndex));
  assert.equal(core.summarize(bank, state, 1).correct, 1);
  assert.equal(core.summarize(bank, state, 1).answered, 1);
  assert.equal(state.groups[10].answers[600], 4);
});

test("submitting scores the whole group and refreshes only the selected group", () => {
  let state = core.createState(bank);
  state = core.selectAnswer(bank, state, 1, 1, bank.questions[0].correctIndex);
  state = core.selectAnswer(bank, state, 1, 2, (bank.questions[1].correctIndex + 1) % 5);
  state = core.selectAnswer(bank, state, 2, 51, bank.questions[50].correctIndex);
  const previous = plain(state);
  const next = core.submitGroup(bank, state, 1, "2026-01-01T00:00:00.000Z");
  assert.deepEqual(plain(next.groups[1].answers), {});
  assert.deepEqual(plain(next.groups[2]), previous.groups[2]);
  assert.equal(next.groups[1].lastResult.correct, 1);
  assert.equal(next.groups[1].lastResult.incorrect, 1);
  assert.equal(next.groups[1].lastResult.unanswered, 48);
  assert.equal(next.groups[1].lastResult.total, 50);
  assert.equal(next.groups[1].attempts, 1);
  const large = core.submitGroup(bank, core.selectAnswer(bank, state, 9, 401, 0), 9, "2026-01-01T00:00:00.000Z");
  assert.equal(large.groups[9].lastResult.total, 100);
  assert.equal(large.groups[9].lastResult.unanswered, 99);
  assert.equal(Object.keys(state.groups[1].answers).length, 2);
  core.validateState(next, bank);
  const storage = memoryStorage();
  storage.setItem("progress", JSON.stringify(next));
  assert.equal(core.readState(storage, "progress", bank).groups[1].lastResult.correct, 1);
  assert.throws(() => core.submitGroup(bank, next, 1), /at least one question/);
});

test("corrupt progress and storage failures are reported without clearing data", () => {
  const storage = memoryStorage();
  storage.setItem("progress", "{broken");
  assert.throws(() => core.readState(storage, "progress", bank));
  assert.equal(storage.getItem("progress"), "{broken");
  const invalid = plain(core.createState(bank));
  invalid.groups[1].answers[51] = 0;
  assert.throws(() => core.validateState(invalid, bank), /invalid/);
  const working = memoryStorage();
  const original = JSON.stringify(core.createState(bank));
  working.setItem("progress", original);
  const blocked = { getItem: working.getItem, setItem() { throw new Error("Storage full"); } };
  assert.throws(() => core.persistState(blocked, "progress", bank, latest => core.selectAnswer(bank, latest, 1, 1, 0)), /Storage full/);
  assert.equal(working.getItem("progress"), original);
  assert.throws(() => core.selectAnswer(bank, core.createState(bank), 1, 51, 0), /does not belong/);
  assert.throws(() => core.selectAnswer(bank, core.createState(bank), 1, 1, 5), /does not belong/);
});

test("overall tracker accumulates answers and submissions independently of group attempts", () => {
  let tracker = core.createTracker();
  tracker = core.recordAnswer(tracker, bank.questions[0], (bank.questions[0].correctIndex + 1) % 5);
  tracker = core.recordAnswer(tracker, bank.questions[0], bank.questions[0].correctIndex);
  tracker = core.recordAnswer(tracker, bank.questions[450], bank.questions[450].correctIndex);
  const submitted = core.submitGroup(bank, core.selectAnswer(bank, core.createState(bank), 1, 1, 0), 1, "2026-01-01T00:00:00.000Z");
  tracker = core.recordSubmission(tracker, submitted.groups[1].lastResult);
  core.validateTracker(tracker);
  const report = core.trackerReport(bank, tracker);
  assert.equal(report.totals.attempted, 2);
  assert.equal(report.totals.answers, 3);
  assert.equal(report.totals.correctAnswers, 2);
  assert.equal(report.totals.currentlyCorrect, 2);
  assert.equal(report.groups[0].submissions, 1);
  assert.equal(report.groups[8].attempted, 1);
  assert.throws(() => core.validateTracker({ version: 9 }), /invalid/);
});
