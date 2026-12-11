(function () {
  "use strict";

  const GROUPS = Object.freeze([
    ...Array.from({ length: 8 }, (_, index) => ({ id: index + 1, start: index * 50 + 1, size: 50 })),
    { id: 9, start: 401, size: 100 },
    { id: 10, start: 501, size: 100 },
    { id: 11, start: 601, size: 86 },
  ]);
  const TOTAL = 686;

  function groupInfo(groupId) {
    const group = GROUPS[groupId - 1];
    if (!Number.isInteger(groupId) || !group) throw new Error("Invalid question group.");
    return group;
  }

  function validateBank(bank) {
    if (!bank || bank.version !== 1 || bank.questions?.length !== TOTAL) {
      throw new Error("The question bank must contain 686 questions in eleven groups.");
    }
    bank.questions.forEach((question, index) => {
      if (question.id !== index + 1 || typeof question.prompt !== "string" || !question.prompt.trim() ||
          !Array.isArray(question.options) || question.options.length !== 5 ||
          question.options.some(option => typeof option !== "string" || !option.trim()) ||
          !Number.isInteger(question.correctIndex) || question.correctIndex < 0 || question.correctIndex > 4 ||
          typeof question.answer !== "string" || typeof question.explanation !== "string" ||
          (question.sourcePage !== null && (!Number.isInteger(question.sourcePage) || question.sourcePage < 1 || question.sourcePage > 217))) {
        throw new Error(`Question ${index + 1} is incomplete or invalid.`);
      }
    });
    return bank;
  }

  function groupQuestions(bank, groupId) {
    const { start, size } = groupInfo(groupId);
    return bank.questions.slice(start - 1, start - 1 + size);
  }

  function createState(bank) {
    return {
      schemaVersion: 2,
      bankVersion: bank.version,
      lastGroup: 1,
      groups: Object.fromEntries(GROUPS.map(group => [
        group.id, { answers: {}, lastResult: null, attempts: 0 },
      ])),
    };
  }

  function validateState(state, bank) {
    if (!state || state.schemaVersion !== 2 || state.bankVersion !== bank.version ||
        !Number.isInteger(state.lastGroup) || state.lastGroup < 1 || state.lastGroup > GROUPS.length ||
        !state.groups || Array.isArray(state.groups) || Object.keys(state.groups).length !== GROUPS.length) {
      throw new Error("Saved progress has an unsupported or invalid format.");
    }
    for (const { id: groupId, start, size } of GROUPS) {
      const group = state.groups[groupId];
      if (!group || !Number.isInteger(group.attempts) || group.attempts < 0 || !group.answers || typeof group.answers !== "object" || Array.isArray(group.answers)) {
        throw new Error(`Saved progress for group ${groupId} is invalid.`);
      }
      for (const [id, choice] of Object.entries(group.answers)) {
        const questionId = Number(id);
        if (String(questionId) !== id || !Number.isInteger(questionId) ||
            questionId < start || questionId >= start + size ||
            !Number.isInteger(choice) || choice < 0 || choice > 4) {
          throw new Error(`Saved answer ${id} in group ${groupId} is invalid.`);
        }
      }
      if (group.lastResult !== null) {
        const result = group.lastResult;
        if (!result || result.groupId !== groupId || result.total !== size ||
            [result.correct, result.incorrect, result.unanswered].some(count => !Number.isInteger(count) || count < 0) ||
            result.correct + result.incorrect + result.unanswered !== size ||
            typeof result.submittedAt !== "string" || !Number.isFinite(Date.parse(result.submittedAt))) {
          throw new Error(`Saved result for group ${groupId} is invalid.`);
        }
      }
    }
    return state;
  }

  function summarize(bank, state, groupId) {
    const questions = groupQuestions(bank, groupId);
    const answers = state.groups[groupId].answers;
    let correct = 0;
    let incorrect = 0;
    for (const question of questions) {
      if (Object.hasOwn(answers, question.id)) {
        if (answers[question.id] === question.correctIndex) correct++;
        else incorrect++;
      }
    }
    return { groupId, total: questions.length, answered: correct + incorrect, correct, incorrect, unanswered: questions.length - correct - incorrect };
  }

  function selectAnswer(bank, state, groupId, questionId, choice) {
    if (!groupQuestions(bank, groupId).some(question => question.id === questionId) ||
        !Number.isInteger(choice) || choice < 0 || choice > 4) {
      throw new Error("The selected answer does not belong to this group.");
    }
    return {
      ...state,
      lastGroup: groupId,
      groups: {
        ...state.groups,
        [groupId]: {
          ...state.groups[groupId],
          answers: { ...state.groups[groupId].answers, [questionId]: choice },
        },
      },
    };
  }

  function submitGroup(bank, state, groupId, submittedAt = new Date().toISOString()) {
    const result = { ...summarize(bank, state, groupId), submittedAt };
    if (!result.answered) throw new Error("Answer at least one question before submitting.");
    return {
      ...state,
      lastGroup: groupId,
      groups: { ...state.groups, [groupId]: { answers: {}, lastResult: result, attempts: state.groups[groupId].attempts + 1 } },
    };
  }

  function readState(storage, key, bank) {
    const saved = storage.getItem(key);
    if (saved === null) return createState(bank);
    const parsed = JSON.parse(saved);
    // Progress saved before group 11 existed gets an empty entry for the new group.
    if (parsed && parsed.groups && !Array.isArray(parsed.groups)) {
      for (const { id } of GROUPS) parsed.groups[id] = parsed.groups[id] || { answers: {}, lastResult: null, attempts: 0 };
    }
    return validateState(parsed, bank);
  }

  function persistState(storage, key, bank, update) {
    // Read the latest copy so another tab's group progress is not overwritten.
    const next = validateState(update(readState(storage, key, bank)), bank);
    storage.setItem(key, JSON.stringify(next));
    return next;
  }

  const TRACKER_VERSION = 1;

  function createTracker() {
    return { version: TRACKER_VERSION, questions: {}, submissions: [] };
  }

  function validateTracker(tracker) {
    if (!tracker || tracker.version !== TRACKER_VERSION || !tracker.questions || typeof tracker.questions !== "object" ||
        Array.isArray(tracker.questions) || !Array.isArray(tracker.submissions)) {
      throw new Error("Saved overall tracker has an unsupported or invalid format.");
    }
    return tracker;
  }

  // Tracker entry per question: n = times answered, c = times correct, last = latest answer was correct (1/0).
  function recordAnswer(tracker, question, choice) {
    const previous = tracker.questions[question.id] || { n: 0, c: 0, last: 0 };
    const correct = choice === question.correctIndex ? 1 : 0;
    return {
      ...tracker,
      questions: { ...tracker.questions, [question.id]: { n: previous.n + 1, c: previous.c + correct, last: correct } },
    };
  }

  function recordSubmission(tracker, result) {
    const { groupId, total, correct, incorrect, unanswered, submittedAt } = result;
    return { ...tracker, submissions: [...tracker.submissions, { groupId, total, correct, incorrect, unanswered, submittedAt }] };
  }

  function trackerReport(bank, tracker) {
    const groups = GROUPS.map(group => {
      let attempted = 0;
      let currentlyCorrect = 0;
      let answers = 0;
      let correctAnswers = 0;
      for (let id = group.start; id < group.start + group.size; id++) {
        const entry = tracker.questions[id];
        if (!entry) continue;
        attempted++;
        currentlyCorrect += entry.last;
        answers += entry.n;
        correctAnswers += entry.c;
      }
      const subs = tracker.submissions.filter(sub => sub.groupId === group.id);
      const best = subs.reduce((top, sub) => (top === null || sub.correct > top.correct ? sub : top), null);
      return {
        groupId: group.id, size: group.size, attempted, currentlyCorrect, answers, correctAnswers,
        submissions: subs.length, best, last: subs.at(-1) || null,
      };
    });
    const sum = key => groups.reduce((total, group) => total + group[key], 0);
    return {
      groups,
      totals: {
        questions: TOTAL, attempted: sum("attempted"), currentlyCorrect: sum("currentlyCorrect"),
        answers: sum("answers"), correctAnswers: sum("correctAnswers"), submissions: tracker.submissions.length,
      },
    };
  }

  globalThis.IC86Quiz = Object.freeze({
    createTracker, validateTracker, recordAnswer, recordSubmission, trackerReport,
    GROUPS, TOTAL, groupInfo, validateBank, groupQuestions, createState, validateState,
    summarize, selectAnswer, submitGroup, readState, persistState,
  });
})();
