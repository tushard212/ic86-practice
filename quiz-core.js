(function () {
  "use strict";

  function validateBank(bank) {
    if (!bank || bank.version !== 1 || bank.groupSize !== 50 || bank.questions?.length !== 400) {
      throw new Error("The question bank must contain 400 questions in groups of 50.");
    }
    bank.questions.forEach((question, index) => {
      if (question.id !== index + 1 || typeof question.prompt !== "string" || !question.prompt.trim() ||
          !Array.isArray(question.options) || question.options.length !== 5 ||
          question.options.some(option => typeof option !== "string" || !option.trim()) ||
          !Number.isInteger(question.correctIndex) || question.correctIndex < 0 || question.correctIndex > 4 ||
          typeof question.answer !== "string" || typeof question.explanation !== "string" ||
          !Number.isInteger(question.sourcePage) || question.sourcePage < 1 || question.sourcePage > 217) {
        throw new Error(`Question ${index + 1} is incomplete or invalid.`);
      }
    });
    return bank;
  }

  function groupQuestions(bank, groupId) {
    if (!Number.isInteger(groupId) || groupId < 1 || groupId > 8) {
      throw new Error("Invalid question group.");
    }
    return bank.questions.slice((groupId - 1) * 50, groupId * 50);
  }

  function createState(bank) {
    return {
      schemaVersion: 1,
      bankVersion: bank.version,
      lastGroup: 1,
      groups: Object.fromEntries(Array.from({ length: 8 }, (_, index) => [
        index + 1, { answers: {}, lastResult: null },
      ])),
    };
  }

  function validateState(state, bank) {
    if (!state || state.schemaVersion !== 1 || state.bankVersion !== bank.version ||
        !Number.isInteger(state.lastGroup) || state.lastGroup < 1 || state.lastGroup > 8 ||
        !state.groups || Array.isArray(state.groups) || Object.keys(state.groups).length !== 8) {
      throw new Error("Saved progress has an unsupported or invalid format.");
    }
    for (let groupId = 1; groupId <= 8; groupId++) {
      const group = state.groups[groupId];
      if (!group || !group.answers || typeof group.answers !== "object" || Array.isArray(group.answers)) {
        throw new Error(`Saved progress for group ${groupId} is invalid.`);
      }
      for (const [id, choice] of Object.entries(group.answers)) {
        const questionId = Number(id);
        if (String(questionId) !== id || !Number.isInteger(questionId) ||
            questionId < (groupId - 1) * 50 + 1 || questionId > groupId * 50 ||
            !Number.isInteger(choice) || choice < 0 || choice > 4) {
          throw new Error(`Saved answer ${id} in group ${groupId} is invalid.`);
        }
      }
      if (group.lastResult !== null) {
        const result = group.lastResult;
        if (!result || result.groupId !== groupId || result.total !== 50 ||
            [result.correct, result.incorrect, result.unanswered].some(count => !Number.isInteger(count) || count < 0) ||
            result.correct + result.incorrect + result.unanswered !== 50 ||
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
      groups: { ...state.groups, [groupId]: { answers: {}, lastResult: result } },
    };
  }

  function readState(storage, key, bank) {
    const saved = storage.getItem(key);
    return saved === null ? createState(bank) : validateState(JSON.parse(saved), bank);
  }

  function persistState(storage, key, bank, update) {
    // Read the latest copy so another tab's group progress is not overwritten.
    const next = validateState(update(readState(storage, key, bank)), bank);
    storage.setItem(key, JSON.stringify(next));
    return next;
  }

  globalThis.IC86Quiz = Object.freeze({
    validateBank, groupQuestions, createState, validateState,
    summarize, selectAnswer, submitGroup, readState, persistState,
  });
})();
