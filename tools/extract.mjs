import { copyFile, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { getDocument } from "pdfjs-dist/legacy/build/pdf.mjs";

const sections = [
  { title: "Timed exam", start: 2, end: 51, count: 100 },
  { title: "Revision section 1", start: 54, end: 79, count: 50 },
  { title: "Revision section 2", start: 81, end: 106, count: 50 },
  { title: "Revision Test 4", start: 108, end: 133, count: 50 },
  { title: "Revision Test 3", start: 135, end: 161, count: 50 },
  { title: "Revision section 5", start: 163, end: 190, count: 50 },
  { title: "Revision Test 2", start: 192, end: 217, count: 50 },
];

// Some table labels are vertically displaced from the text in their cells.
// These page-coordinate repairs change reading order, never the source answer key.
const labelRepairs = {
  66: [["Question25", 575, 594], ["(e)", 203, 189]],
  68: [["(a)", 543, 556], ["(b)", 530, 543], ["(c)", 518, 530], ["(d)", 505, 515], ["(e)", 492, 501]],
  71: [["(a)", 497, 509], ["(b)", 484, 495], ["(c)", 472, 482], ["(d)", 459, 468], ["(e)", 446, 454], ["Correct Answer", 370, 379], ["Answer Explanation", 358, 365]],
  73: [["(a)", 246, 259], ["(b)", 234, 246], ["(c)", 221, 234], ["(d)", 208, 221]],
  76: [["(a)", 467, 478], ["(b)", 454, 464], ["(c)", 442, 451], ["(d)", 429, 437], ["(e)", 417, 424], ["Correct Answer", 328, 332], ["Answer Explanation", 315, 319], ["Question46", 252, 262]],
  77: [["(a)", 502, 515], ["(b)", 489, 502], ["(c)", 477, 489], ["(d)", 464, 474], ["(e)", 451, 460]],
  89: [["Question17", 609, 615], ["(a)", 571, 590]],
  93: [["(a)", 358, 364]],
  94: [["(a)", 604, 595], ["(b)", 592, 582], ["(c)", 579, 568], ["(d)", 568, 555], ["(e)", 555, 541]],
  95: [["Question30", 379, 387], ["(a)", 303, 311]],
  97: [["Question34", 287, 294]],
  98: [["(a)", 333, 344], ["(b)", 308, 318], ["(c)", 295, 305], ["(d)", 282, 291], ["(e)", 270, 278], ["Correct Answer", 131, 138]],
  101: [["(a)", 584, 596], ["(b)", 571, 584]],
  102: [["(a)", 217, 229], ["(b)", 205, 217], ["(c)", 192, 202], ["(d)", 179, 188], ["(e)", 167, 175], ["Correct Answer", 116, 124], ["Answer Explanation", 103, 111]],
  103: [["(a)", 584, 595], ["(b)", 558, 570], ["(c)", 533, 545], ["(d)", 508, 519], ["(e)", 482, 494]],
  122: [["(a)", 594, 603], ["(b)", 581, 590], ["(c)", 568, 577], ["(d)", 556, 564], ["(e)", 543, 551]],
  129: [["(a)", 606, 619]],
  132: [["(a)", 606, 618], ["(b)", 594, 606], ["(c)", 581, 594], ["(d)", 568, 581]],
  144: [["Question20", 397, 401]],
  148: [["Question28", 374, 381], ["(a)", 356, 371]],
  149: [["Question30", 372, 376], ["(a)", 354, 367], ["(b)", 345, 358]],
  153: [["Question38", 373, 380], ["(a)", 328, 343]],
  154: [["(a)", 529, 537], ["(b)", 519, 529], ["(c)", 510, 519]],
  155: [["(a)", 538, 547], ["(b)", 529, 538], ["(c)", 519, 526], ["(d)", 510, 517]],
  200: [["(a)", 279, 286]],
  205: [["Question28", 276, 280], ["(a)", 568, 576], ["(b)", 556, 564], ["(a)", 238, 242], ["(b)", 225, 230]],
  206: [["Question30", 328, 349]],
  209: [["(a)", 606, 614], ["(b)", 594, 602], ["(c)", 581, 588], ["(d)", 568, 575], ["(e)", 556, 562], ["Correct Answer", 454, 461]],
  211: [["(a)", 606, 619]],
  214: [["(a)", 568, 581], ["(b)", 556, 568], ["(c)", 543, 556], ["(d)", 530, 543], ["(e)", 518, 530], ["(a)", 277, 286], ["(b)", 265, 273], ["(c)", 252, 260]],
};

const source = resolve(process.argv[2] ?? "source.pdf");
const pdf = await getDocument({
  data: new Uint8Array(await readFile(source)),
  useSystemFonts: true,
}).promise;

const pages = [];
for (let number = 1; number <= pdf.numPages; number++) {
  const page = await pdf.getPage(number);
  const content = await page.getTextContent();
  const items = content.items.filter(item => "str" in item && item.str.trim());
  if (!process.argv.includes("--inspect")) {
    for (const [label, from, to] of labelRepairs[number] ?? []) {
      const item = items.find(item => item.str.trim() === label && Math.abs(item.transform[5] - from) < 2);
      if (!item) throw new Error(`Missing expected layout label on page ${number}: ${label} at ${from}`);
      item.transform[5] = to;
    }
    if (number === 120) {
      const ordinal = items.find(item => item.str.trim() === "st,");
      if (!ordinal) throw new Error("Missing expected superscript on page 120");
      ordinal.transform[5] = 386;
    }
  }
  const rows = [];
  for (const item of items.sort((a, b) => b.transform[5] - a.transform[5] || a.transform[4] - b.transform[4])) {
    let row = rows.find(candidate => Math.abs(candidate.y - item.transform[5]) < 2);
    if (!row) {
      row = { y: item.transform[5], items: [] };
      rows.push(row);
    }
    row.items.push({ x: item.transform[4], width: item.width, text: item.str });
  }
  pages.push({
    number,
    width: page.view[2],
    height: page.view[3],
    lines: rows.map(row => ({
      y: Math.round(row.y),
      text: row.items.sort((a, b) => a.x - b.x).reduce((text, item, index, items) => {
        const previous = items[index - 1];
        const separator = previous && item.x - previous.x - previous.width > 0.8 ? " " : "";
        return text + separator + item.text;
      }, "").replace(/[ \t]+/g, " ").trim(),
    })),
  });
}

if (process.argv.includes("--inspect")) {
  const output = resolve(process.argv[process.argv.indexOf("--inspect") + 1]);
  await writeFile(output, pages.map(page => `=== PAGE ${page.number} ===\n${page.lines.map(line => `${line.y}: ${line.text}`).join("\n")}`).join("\n\n"));
  console.log(`Inspected ${pages.length} pages: ${output}`);
} else {
  const questions = [];
  const issues = [];
  const normalize = text => text.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
  for (const section of sections) {
    const entries = [];
    let current;
    let mode;
    for (const page of pages.filter(page => page.number >= section.start && page.number <= section.end)) {
      for (const { text } of page.lines) {
        if (text === "-" || /^(?:Copyright\b|WWW\.TOP4SURE|[‘']REAL FEEL|LAST DAY REVISION TEST|THIS IS A REAL FEEL|IN 2 HOURS)/.test(text)) continue;
        if (/^Your feedback/.test(text)) break;
        if (/^(?:info@top4sure|ALL THE BEST)/.test(text)) continue;
        const question = /^Question\s*(\d+)\s*(.*)$/.exec(text);
        if (question) {
          current = {
            id: questions.length + entries.length + 1,
            sourceSection: section.title,
            sourceNumber: Number(question[1]),
            sourcePage: page.number,
            prompt: [question[2]],
            options: [],
            answer: [],
            explanation: [],
          };
          entries.push(current);
          mode = "prompt";
          continue;
        }
        if (!current) continue;
        const explanation = /^Answer Explanation\s*(.*)$/.exec(text);
        if (explanation) {
          mode = "explanation";
          current.explanation.push(explanation[1]);
          continue;
        }
        const answer = /^(?:Correct Answer|Answer)\s*(.*)$/.exec(text);
        if (answer) {
          mode = "answer";
          current.answer.push(answer[1]);
          continue;
        }
        const option = /^\(([a-e])\)\s*(.*)$/.exec(text);
        if (option && (mode === "prompt" || mode === "option")) {
          current.options.push({ label: option[1], lines: [option[2]] });
          mode = "option";
          continue;
        }
        if (mode === "option") current.options.at(-1).lines.push(text);
        else current[mode].push(text);
      }
    }
    if (entries.length !== section.count) issues.push(`${section.title}: ${entries.length} questions, expected ${section.count}`);
    entries.forEach((entry, index) => {
      if (entry.sourceNumber !== index + 1) issues.push(`Question ${entry.id}: unexpected source number ${entry.sourceNumber}`);
      entry.prompt = entry.prompt.filter(Boolean).join("\n");
      entry.options = entry.options.map(option => option.lines.filter(Boolean).join(" "));
      entry.answer = entry.answer.filter(Boolean).join(" ");
      entry.explanation = entry.explanation.filter(Boolean).join("\n");
      entry.correctIndex = entry.options.findIndex(option => normalize(option) === normalize(entry.answer));
      if (entry.options.length !== 5 || entry.options.some(option => !option) || !entry.prompt || entry.correctIndex < 0) {
        issues.push(`Question ${entry.id} (page ${entry.sourcePage}): ${JSON.stringify(entry)}`);
      }
    });
    questions.push(...entries);
  }
  if (issues.length) throw new Error(issues.join("\n"));
  if (questions.length !== 400) throw new Error(`Expected 400 questions, found ${questions.length}`);
  const bank = {
    version: 1,
    title: "IC 86 - Risk Management",
    sourceFile: "Ic 86 mcq (1).pdf",
    groupSize: 50,
    questions,
  };
  await writeFile(resolve("questions.js"), `globalThis.IC86_BANK = ${JSON.stringify(bank, null, 2)};\n`);
  if (source !== resolve("source.pdf")) await copyFile(source, resolve("source.pdf"));
  console.log(`Extracted ${questions.length} questions in 8 groups of 50.`);
  console.log(`Source entries without explanations: ${questions.filter(question => !question.explanation).map(question => question.id).join(", ")}`);
}
