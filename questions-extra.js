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
})();
