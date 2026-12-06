# IC 86 practice

## Public website

GitHub Pages URL: <https://tushard212.github.io/ic86-practice/>

The public repository contains the ready-to-use website files. Extraction tools and automated tests are included in the complete local project and downloadable project archive.

Progress on the public website is separate from the local-file and local-server versions. Use the same website address and browser to resume your answers.

## Local use

Open [index.html](./index.html) in a modern browser. No installation, internet connection, or account is needed. Keep the website files together.

Alternatively, with Node.js installed:

```powershell
Set-Location -LiteralPath '.\ic86-practice'
npm start
```

Open <http://127.0.0.1:4173>. Stop the server with Ctrl+C.

## How it works

- All 400 PDF question entries, including repeats, are retained in PDF order in eight linked groups of 50.
- Select one option to immediately see the correct answer and the source explanation. Answers can be changed before submission.
- Each group keeps its own answers. Refreshing, closing the page, returning home, and switching groups do not reset attempts.
- **Submit group** displays the score and clears only that group's answers for a fresh attempt. Unanswered questions are included in the 50-question total. The previous submitted score remains visible.
- Every question links to its original PDF page.
- Progress is saved synchronously in local browser storage. It is not synchronized across devices, browsers, or different website addresses. Use the same opening method consistently: a local file and the local-server address have separate saved progress.
- Private browsing or clearing browser data can remove progress. If saving fails, the website displays an error and pauses answering/submission rather than pretending to save. Unreadable saved data is not automatically cleared.

## Source accuracy

The supplied TOP4SURE PDF is reproduced based on your confirmation that you have permission to convert and publicly publish the question bank and source PDF. Do not redistribute beyond that permission.

Source answer keys and explanations are retained, including apparent inconsistencies. No independent factual corrections or invented explanations have been added. Global questions **58, 222, 253, 269, and 370** have no explanation in the PDF and explicitly say so in the website.

The PDF restarts its question numbers and repeats some revision titles. The website uses unique question numbers 1-400; the PDF links retain the original page, section, and question number. The extractor includes checked coordinate repairs for misaligned table labels and preserves explanations continuing across pages.

## Validation and regeneration

These commands require the complete local project or project archive, not just the public runtime-only repository.

```powershell
npm test
```

The ready-to-use website needs no npm dependencies. To regenerate the bank from the included PDF:

```powershell
npm ci
npm run extract
```

To extract the original file instead:

```powershell
npm run extract -- '..\Ic 86 mcq (1).pdf'
```

Extraction validates the exact entry count, sequential source numbering, all five options, and answer-to-option matches. It writes [questions.js](./questions.js) and includes a local copy of the source as [source.pdf](./source.pdf).
