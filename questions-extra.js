(function () {
  "use strict";

  const bank = globalThis.IC86_BANK;
  const sets = [
    { rows: globalThis.IC86_EXTRA_9, section: "Extra practice - Group 9" },
    { rows: globalThis.IC86_EXTRA_10, section: "Extra practice - Group 10" },
  ];
  for (const { rows, section } of sets) {
    rows.forEach(([prompt, answer, wrong, explanation], index) => {
      // Rotate the correct option through all five positions deterministically.
      const correctIndex = (index * 3 + 1) % 5;
      const options = [...wrong];
      options.splice(correctIndex, 0, answer);
      bank.questions.push({
        id: bank.questions.length + 1,
        sourceSection: section,
        sourceNumber: index + 1,
        sourcePage: null,
        prompt, options, answer, correctIndex, explanation,
      });
    });
  }
  delete globalThis.IC86_EXTRA_9;
  delete globalThis.IC86_EXTRA_10;

  // Group 11 (special): copies of PDF questions on Basel, finite risk / ART tools and full forms, plus added full-form questions.
  const copies = globalThis.IC86_SPECIAL_IDS.map(sourceId => {
    const original = bank.questions[sourceId - 1];
    return { ...original, options: [...original.options], id: 0 };
  });
  for (const copy of copies) {
    copy.id = bank.questions.length + 1;
    bank.questions.push(copy);
  }
  globalThis.IC86_EXTRA_11.forEach(([prompt, answer, wrong, explanation], index) => {
    const correctIndex = (index * 3 + 2) % 5;
    const options = [...wrong];
    options.splice(correctIndex, 0, answer);
    bank.questions.push({
      id: bank.questions.length + 1,
      sourceSection: "Special group - added full forms",
      sourceNumber: index + 1,
      sourcePage: null,
      prompt, options, answer, correctIndex, explanation,
    });
  });
  delete globalThis.IC86_EXTRA_11;
  delete globalThis.IC86_SPECIAL_IDS;
})();
