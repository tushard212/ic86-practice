(function () {
  "use strict";

  const storageKey = "ic86-practice:v2";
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
      byId("save-status").textContent = "Saved until you close this tab";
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
    const { start, size } = core.groupInfo(groupId);
    return `${start}-${start + size - 1}`;
  }

  function renderHome() {
    const cards = byId("group-cards");
    cards.replaceChildren();
    let total = 0;
    for (const { id: groupId, size } of core.GROUPS) {
      const summary = core.summarize(bank, state, groupId);
      total += summary.answered;
      const card = element("a", "group-card");
      card.href = `#group-${groupId}`;
      card.setAttribute("aria-label", `Group ${groupId}, questions ${groupRange(groupId)}, ${summary.answered} of ${size} answered`);
      const top = element("div", "card-top");
      top.append(element("span", "group-number", String(groupId).padStart(2, "0")), element("span", "card-arrow", "\u2197"));
      card.append(top, element("h3", "", groupId === 11 ? "Group 11 \u00b7 Special" : `Group ${groupId}`), element("p", "muted", groupId === 11 ? `Basel, finite risk / ART, full forms \u00b7 ${size} questions` : `Questions ${groupRange(groupId)}`));
      const progress = element("progress");
      progress.max = size;
      progress.value = summary.answered;
      progress.setAttribute("aria-label", `Group ${groupId} completion`);
      card.append(progress, element("span", "card-progress", summary.answered ? `${summary.answered} / ${size} answered` : "Ready when you are"));
      const attempts = state.groups[groupId].attempts;
      card.append(element("span", "card-counter", `Attempts: ${attempts} \u00b7 Correct: ${summary.correct} \u00b7 Incorrect: ${summary.incorrect}`));
      if (state.groups[groupId].lastResult) card.append(element("span", "card-result", `Last score: ${state.groups[groupId].lastResult.correct} / ${size}`));
      cards.append(card);
    }
    byId("total-progress").value = total;
    byId("total-progress-label").textContent = `${total} of ${core.TOTAL} answered in this session`;
    const resume = byId("resume-link");
    resume.href = `#group-${state.lastGroup}`;
    resume.textContent = total ? `Continue group ${state.lastGroup} \u2192` : "Start practicing \u2192";
  }

  function renderStats() {
    const summary = core.summarize(bank, state, activeGroup);
    byId("answered-count").textContent = `${summary.answered} / ${summary.total}`;
    byId("float-count").textContent = `Group ${activeGroup}: ${summary.answered} / ${summary.total} answered`;
    byId("group-progress").max = summary.total;
    byId("group-progress").value = summary.answered;
    byId("attempt-count").textContent = state.groups[activeGroup].attempts;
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
      byId("last-result").textContent = `Last submitted score: ${last.correct} / ${last.total} (${last.incorrect} incorrect, ${last.unanswered} unanswered). This is a new, separately saved attempt.`;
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
      element("h4", "", "Explanation"),
      element("p", "explanation", question.explanation || "No explanation was provided for this question in the PDF."),
    );
  }

  function createQuestion(question) {
    const article = element("article", "question-card");
    article.id = `question-${question.id}`;
    const meta = element("div", "question-meta");
    meta.append(element("span", "eyebrow", `QUESTION ${question.id}`), element("span", "question-status", "Unanswered"));
    if (question.sourcePage === null) {
      meta.append(element("span", "source-link", "Added practice question"));
    } else {
      const source = element("a", "source-link", `PDF p. ${question.sourcePage} \u2197`);
      source.href = `source.pdf#page=${question.sourcePage}`;
      source.target = "_blank";
      source.rel = "noopener";
      source.title = `${question.sourceSection}, original question ${question.sourceNumber}`;
      meta.append(source);
    }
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
          updateTracker(tracker => core.recordAnswer(tracker, question, index));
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
    byId("group-range").textContent = `QUESTIONS ${groupRange(groupId)} / ${core.groupInfo(groupId).size} QUESTIONS`;
    const tabs = byId("group-tabs");
    const grid = byId("question-grid");
    const list = byId("question-list");
    tabs.replaceChildren();
    grid.replaceChildren();
    list.replaceChildren();
    for (let id = 1; id <= core.GROUPS.length; id++) {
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

  const trackerKey = "ic86-practice:tracker:v1";

  function readTracker() {
    const saved = localStorage.getItem(trackerKey);
    return saved === null ? core.createTracker() : core.validateTracker(JSON.parse(saved));
  }

  // The tracker lives in localStorage so the overall report survives refresh and closing the browser.
  function updateTracker(update) {
    try {
      localStorage.setItem(trackerKey, JSON.stringify(update(readTracker())));
    } catch (error) {
      console.error("Overall tracker could not be updated.", error);
      const note = byId("tracker-status");
      note.textContent = "Overall report could not be saved";
      note.classList.add("save-error");
    }
  }

  const pct = (part, whole) => (whole ? `${Math.round(part / whole * 100)}%` : "-");

  function renderReport() {
    const body = byId("report-body");
    body.replaceChildren();
    let report;
    let tracker;
    try {
      tracker = readTracker();
      report = core.trackerReport(bank, tracker);
    } catch (error) {
      body.append(element("p", "error-banner", "The overall report could not be read. It has not been cleared."));
      return;
    }
    const { totals } = report;
    const stats = element("div", "report-stats");
    [
      ["Questions attempted", `${totals.attempted} / ${totals.questions}`],
      ["Latest answer correct", `${totals.currentlyCorrect} (${pct(totals.currentlyCorrect, totals.attempted)})`],
      ["Total answers given", String(totals.answers)],
      ["Overall accuracy", pct(totals.correctAnswers, totals.answers)],
      ["Groups submitted", String(totals.submissions)],
    ].forEach(([label, value]) => {
      const box = element("div", "report-stat");
      box.append(element("strong", "", value), element("span", "muted", label));
      stats.append(box);
    });
    const overall = element("progress");
    overall.max = totals.questions;
    overall.value = totals.attempted;
    overall.setAttribute("aria-label", "Overall questions attempted");
    const table = element("table", "report-table");
    const head = table.createTHead().insertRow();
    ["Group", "Attempted", "Latest correct", "Accuracy", "Submits", "Best score", "Last score"].forEach(text => head.append(Object.assign(document.createElement("th"), { textContent: text })));
    const rows = table.createTBody();
    const score = sub => (sub ? `${sub.correct} / ${sub.total}` : "-");
    for (const group of report.groups) {
      const row = rows.insertRow();
      [`Group ${group.groupId}`, `${group.attempted} / ${group.size}`, String(group.currentlyCorrect), pct(group.correctAnswers, group.answers),
        String(group.submissions), score(group.best), score(group.last)].forEach(text => { row.insertCell().textContent = text; });
    }
    const history = element("div", "report-history");
    history.append(element("h3", "", "Submission history"));
    if (!tracker.submissions.length) {
      history.append(element("p", "muted", "No groups submitted yet."));
    } else {
      const list = element("ol", "history-list");
      [...tracker.submissions].reverse().slice(0, 50).forEach(sub => {
        list.append(element("li", "", `Group ${sub.groupId}: ${sub.correct} / ${sub.total} correct, ${sub.incorrect} incorrect, ${sub.unanswered} unanswered \u00b7 ${new Date(sub.submittedAt).toLocaleString()}`));
      });
      history.append(list);
    }
    body.append(stats, overall, table, history);
  }

  function route() {
    const isReport = location.hash === "#report";
    const match = /^#group-(\d+)(?:-question-(\d+))?$/.exec(location.hash);
    if (match && !core.GROUPS[Number(match[1]) - 1]) {
      location.hash = "#groups";
      return;
    }
    byId("report-view").hidden = !isReport;
    byId("home-view").hidden = Boolean(match) || isReport;
    byId("practice-view").hidden = !match;
    if (isReport) {
      activeGroup = null;
      renderReport();
      window.scrollTo(0, 0);
      return;
    }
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
    if (questionId && questionId >= core.groupInfo(groupId).start && questionId < core.groupInfo(groupId).start + core.groupInfo(groupId).size) {
      const question = byId(`question-${questionId}`);
      question.scrollIntoView({ block: "start" });
      const radio = question.querySelector("input:checked") || question.querySelector("input");
      radio.focus({ preventScroll: true });
    } else if (changed) {
      window.scrollTo(0, 0);
    }
  }

  const themeKey = "ic86-practice:theme";

  function applyTheme(theme) {
    document.documentElement.dataset.theme = theme;
    const button = byId("theme-toggle");
    button.setAttribute("aria-pressed", String(theme === "dark"));
    button.textContent = theme === "dark" ? "\u2600 Light mode" : "\u263e Dark mode";
    document.querySelector('meta[name="theme-color"]').content = theme === "dark" ? "#0f1a19" : "#142c2a";
  }

  function initTheme() {
    let theme = matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
    try { theme = localStorage.getItem(themeKey) || theme; } catch (error) { /* theme just won't persist */ }
    applyTheme(theme);
    byId("theme-toggle").addEventListener("click", () => {
      theme = theme === "dark" ? "light" : "dark";
      applyTheme(theme);
      try { localStorage.setItem(themeKey, theme); } catch (error) { /* ignore */ }
    });
  }

  initTheme();

  try {
    if (!core) throw new Error("Quiz scripts did not load.");
    bank = core.validateBank(globalThis.IC86_BANK);
    storage = window.sessionStorage;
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

  byId("reset-report").addEventListener("click", () => {
    if (!confirm("Erase the overall report and all history? This cannot be undone.")) return;
    try { localStorage.removeItem(trackerKey); } catch (error) { console.error(error); }
    renderReport();
  });

  byId("submit-group").addEventListener("click", () => {
    if (!commit(latest => core.submitGroup(bank, latest, activeGroup))) return;
    const result = state.groups[activeGroup].lastResult;
    updateTracker(tracker => core.recordSubmission(tracker, result));
    renderGroup(activeGroup);
    byId("result-title").textContent = `Group ${activeGroup} submitted.`;
    byId("result-score").textContent = `${result.correct} / ${result.total}`;
    byId("result-detail").textContent = `${result.correct} correct, ${result.incorrect} incorrect, ${result.unanswered} unanswered. Score: ${Math.round(result.correct / result.total * 100)}%.`;
    byId("result-reset-note").textContent = `Group ${activeGroup} has been refreshed. Your other groups' progress is unchanged.`;
    byId("result-dialog").showModal();
  });
})();
