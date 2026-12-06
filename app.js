(function () {
  "use strict";

  const storageKey = "ic86-practice:v1";
  const core = globalThis.IC86Quiz;
  const byId = id => document.getElementById(id);
  const letters = ["A", "B", "C", "D", "E"];
  let bank;
  let storage;
  let state;
  let activeGroup = null;
  let savingAvailable = true;

  function showError(error, message) {
    console.error(message, error);
    savingAvailable = false;
    const banner = byId("error-banner");
    banner.textContent = message;
    banner.hidden = false;
    byId("save-status").textContent = "Progress could not be saved";
    byId("save-status").classList.add("save-error");
    document.querySelectorAll('input[type="radio"], #submit-group').forEach(control => { control.disabled = true; });
  }

  function commit(update) {
    if (!savingAvailable) return false;
    try {
      state = core.persistState(storage, storageKey, bank, update);
      byId("save-status").textContent = "Saved in this browser";
      return true;
    } catch (error) {
      showError(error, "Your progress could not be saved. No stored progress was cleared. Answering and submission are paused. Enable browser storage or free up space, then reload this page.");
      return false;
    }
  }

  function element(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function groupRange(groupId) {
    return `${(groupId - 1) * 50 + 1}-${groupId * 50}`;
  }

  function renderHome() {
    const cards = byId("group-cards");
    cards.replaceChildren();
    let total = 0;
    for (let groupId = 1; groupId <= 8; groupId++) {
      const summary = core.summarize(bank, state, groupId);
      total += summary.answered;
      const card = element("a", "group-card");
      card.href = `#group-${groupId}`;
      card.setAttribute("aria-label", `Group ${groupId}, questions ${groupRange(groupId)}, ${summary.answered} of 50 answered`);
      const top = element("div", "card-top");
      top.append(element("span", "group-number", String(groupId).padStart(2, "0")), element("span", "card-arrow", "\u2197"));
      card.append(top, element("h3", "", `Group ${groupId}`), element("p", "muted", `Questions ${groupRange(groupId)}`));
      const progress = element("progress");
      progress.max = 50;
      progress.value = summary.answered;
      progress.setAttribute("aria-label", `Group ${groupId} completion`);
      card.append(progress, element("span", "card-progress", summary.answered ? `${summary.answered} / 50 answered` : "Ready when you are"));
      if (state.groups[groupId].lastResult) card.append(element("span", "card-result", `Last score: ${state.groups[groupId].lastResult.correct} / 50`));
      cards.append(card);
    }
    byId("total-progress").value = total;
    byId("total-progress-label").textContent = `${total} of 400 answered in current attempts`;
    const resume = byId("resume-link");
    resume.href = `#group-${state.lastGroup}`;
    resume.textContent = total ? `Continue group ${state.lastGroup} \u2192` : "Start practicing \u2192";
  }

  function renderStats() {
    const summary = core.summarize(bank, state, activeGroup);
    byId("answered-count").textContent = `${summary.answered} / 50`;
    byId("group-progress").value = summary.answered;
    byId("correct-count").textContent = summary.correct;
    byId("incorrect-count").textContent = summary.incorrect;
    byId("submit-group").disabled = !savingAvailable || summary.answered === 0;
    for (const question of core.groupQuestions(bank, activeGroup)) {
      const choice = state.groups[activeGroup].answers[question.id];
      const status = choice === undefined ? "unanswered" : choice === question.correctIndex ? "correct" : "incorrect";
      const link = byId(`jump-${question.id}`);
      link.className = `question-jump ${status}`;
      link.setAttribute("aria-label", `Question ${question.id}, ${status}`);
    }
    const last = state.groups[activeGroup].lastResult;
    byId("last-result").hidden = !last;
    if (last) {
      byId("last-result").textContent = `Last submitted score: ${last.correct} / 50 (${last.incorrect} incorrect, ${last.unanswered} unanswered). This is a new, separately saved attempt.`;
    }
  }

  function renderFeedback(question) {
    const article = byId(`question-${question.id}`);
    const choice = state.groups[activeGroup].answers[question.id];
    const answered = choice !== undefined;
    const correct = answered && choice === question.correctIndex;
    article.querySelectorAll(".option").forEach((label, index) => {
      label.classList.toggle("is-correct", answered && index === question.correctIndex);
      label.classList.toggle("is-incorrect", answered && index === choice && !correct);
      const radio = label.querySelector("input");
      radio.checked = index === choice;
      radio.disabled = !savingAvailable;
      label.querySelector(".option-status").textContent = answered && index === question.correctIndex ? "Correct answer" : answered && index === choice ? "Your answer" : "";
    });
    const status = article.querySelector(".question-status");
    status.textContent = answered ? correct ? "Correct" : "Incorrect" : "Unanswered";
    status.className = `question-status ${answered ? correct ? "correct" : "incorrect" : ""}`;
    const feedback = article.querySelector(".answer-feedback");
    feedback.replaceChildren();
    feedback.hidden = !answered;
    if (!answered) return;
    feedback.className = `answer-feedback ${correct ? "correct" : "incorrect"}`;
    feedback.append(
      element("h3", "", correct ? "That's correct." : "Not quite. Here's the right answer."),
      element("p", "correct-answer", `Correct answer: (${letters[question.correctIndex]}) ${question.answer}`),
      element("h4", "", "Explanation from the PDF"),
      element("p", "explanation", question.explanation || "No explanation was provided for this question in the PDF."),
    );
  }

  function createQuestion(question) {
    const article = element("article", "question-card");
    article.id = `question-${question.id}`;
    const meta = element("div", "question-meta");
    meta.append(element("span", "eyebrow", `QUESTION ${question.id}`), element("span", "question-status", "Unanswered"));
    const source = element("a", "source-link", `PDF p. ${question.sourcePage} \u2197`);
    source.href = `source.pdf#page=${question.sourcePage}`;
    source.target = "_blank";
    source.rel = "noopener";
    source.title = `${question.sourceSection}, original question ${question.sourceNumber}`;
    meta.append(source);
    const fieldset = element("fieldset");
    const legend = element("legend", "question-prompt", question.prompt);
    fieldset.append(legend);
    const options = element("div", "options");
    question.options.forEach((text, index) => {
      const label = element("label", "option");
      const input = element("input");
      input.type = "radio";
      input.name = `question-${question.id}`;
      input.value = String(index);
      input.id = `answer-${question.id}-${index}`;
      input.disabled = !savingAvailable;
      input.addEventListener("change", () => {
        if (commit(latest => core.selectAnswer(bank, latest, activeGroup, question.id, index))) {
          renderFeedback(question);
          renderStats();
        } else {
          renderFeedback(question);
        }
      });
      label.append(input, element("span", "option-letter", letters[index]), element("span", "option-text", text), element("span", "option-status"));
      options.append(label);
    });
    fieldset.append(options);
    const feedback = element("div", "answer-feedback");
    feedback.setAttribute("role", "status");
    feedback.setAttribute("aria-live", "polite");
    feedback.hidden = true;
    article.append(meta, fieldset, feedback);
    return article;
  }

  function renderGroup(groupId) {
    activeGroup = groupId;
    byId("group-title").textContent = `Practice group ${groupId}`;
    byId("group-range").textContent = `QUESTIONS ${groupRange(groupId)} / 50 QUESTIONS`;
    const tabs = byId("group-tabs");
    const grid = byId("question-grid");
    const list = byId("question-list");
    tabs.replaceChildren();
    grid.replaceChildren();
    list.replaceChildren();
    for (let id = 1; id <= 8; id++) {
      const tab = element("a", id === groupId ? "group-tab active" : "group-tab", `Group ${id}`);
      tab.href = `#group-${id}`;
      if (id === groupId) tab.setAttribute("aria-current", "page");
      tabs.append(tab);
    }
    for (const question of core.groupQuestions(bank, groupId)) {
      const jump = element("a", "question-jump", String(question.id));
      jump.id = `jump-${question.id}`;
      jump.href = `#group-${groupId}-question-${question.id}`;
      grid.append(jump);
      list.append(createQuestion(question));
      renderFeedback(question);
    }
    renderStats();
  }

  function route() {
    const match = /^#group-([1-8])(?:-question-(\d+))?$/.exec(location.hash);
    byId("home-view").hidden = Boolean(match);
    byId("practice-view").hidden = !match;
    if (!match) {
      activeGroup = null;
      renderHome();
      window.scrollTo(0, 0);
      return;
    }
    const groupId = Number(match[1]);
    const changed = activeGroup !== groupId;
    if (state.lastGroup !== groupId) commit(latest => ({ ...latest, lastGroup: groupId }));
    if (changed) renderGroup(groupId);
    const questionId = match[2] ? Number(match[2]) : null;
    if (questionId && questionId >= (groupId - 1) * 50 + 1 && questionId <= groupId * 50) {
      const question = byId(`question-${questionId}`);
      question.scrollIntoView({ block: "start" });
      const radio = question.querySelector("input:checked") || question.querySelector("input");
      radio.focus({ preventScroll: true });
    } else if (changed) {
      window.scrollTo(0, 0);
    }
  }

  try {
    if (!core) throw new Error("Quiz scripts did not load.");
    bank = core.validateBank(globalThis.IC86_BANK);
    storage = window.localStorage;
    state = core.readState(storage, storageKey, bank);
    commit(latest => latest);
    route();
  } catch (error) {
    showError(error, "The question bank or saved progress could not be loaded. No stored progress was overwritten. Reload the page after checking browser storage and that all website files are present.");
    return;
  }

  window.addEventListener("hashchange", route);
  window.addEventListener("storage", event => {
    if (event.key !== storageKey && event.key !== null) return;
    try {
      const saved = storage.getItem(storageKey);
      if (saved === null) throw new Error("Saved progress was removed in another tab.");
      state = core.validateState(JSON.parse(saved), bank);
      if (activeGroup) {
        core.groupQuestions(bank, activeGroup).forEach(renderFeedback);
        renderStats();
      } else {
        renderHome();
      }
    } catch (error) {
      showError(error, "Saved progress changed or became unreadable in another tab. Answering is paused to protect your data. Reload after resolving the storage issue.");
    }
  });

  byId("submit-group").addEventListener("click", () => {
    if (!commit(latest => core.submitGroup(bank, latest, activeGroup))) return;
    const result = state.groups[activeGroup].lastResult;
    renderGroup(activeGroup);
    byId("result-title").textContent = `Group ${activeGroup} submitted.`;
    byId("result-score").textContent = `${result.correct} / ${result.total}`;
    byId("result-detail").textContent = `${result.correct} correct, ${result.incorrect} incorrect, ${result.unanswered} unanswered. Score: ${Math.round(result.correct / result.total * 100)}%.`;
    byId("result-reset-note").textContent = `Group ${activeGroup} has been refreshed. Your other groups' progress is unchanged.`;
    byId("result-dialog").showModal();
  });
})();
