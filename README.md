# IC 86 practice

## Public website

GitHub Pages URL: <https://tushard212.github.io/ic86-practice/>

The repository contains the ready-to-use website files at the root, plus the extraction tools, automated tests, the local-only paid-platform reliability layer in [server/](./server/) and its architecture diagrams in [docs/architecture/](./docs/architecture/). Only the root website files are used by the quiz.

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

- All 400 PDF question entries, including repeats, are retained in PDF order in groups 1-8 (50 each). Groups 9 and 10 hold 100 added practice questions each (questions 401-600, in `extra-group-9.js` and `extra-group-10.js`, merged by `questions-extra.js`). Each group shows its attempts, correct and incorrect counters.
- **Overall report** (header link, `#report`) is a consolidated tracker saved in local storage: questions attempted, latest-answer correctness, accuracy, per-group submits/best/last scores and submission history. It survives refresh and closing the browser; an "Erase overall report" button clears it. Per-tab group answers still reset on close.
- Use the header button to switch dark mode; this preference is the only thing remembered across visits.
- Select one option to immediately see the correct answer and the source explanation. Answers can be changed before submission.
- Each group keeps its own answers. Refreshing, returning home, and switching groups do not reset attempts, but closing the tab or browser resets all progress (session storage).
- **Submit group** displays the score and clears only that group's answers for a fresh attempt. Unanswered questions are included in the 50-question total. The previous submitted score remains visible.
- Every question links to its original PDF page.
- Progress is held in session storage for the current tab only, so it is cleared when the tab or browser is closed.
- If saving fails, the website displays an error and pauses answering/submission rather than pretending to save. Unreadable saved data is not automatically cleared.

## Source accuracy

The supplied TOP4SURE PDF is reproduced based on your confirmation that you have permission to convert and publicly publish the question bank and source PDF. Do not redistribute beyond that permission.

Source answer keys and explanations are retained, including apparent inconsistencies. No independent factual corrections or invented explanations have been added. Global questions **58, 222, 253, 269, and 370** have no explanation in the PDF and explicitly say so in the website.

The PDF restarts its question numbers and repeats some revision titles. The website uses unique question numbers 1-400; the PDF links retain the original page, section, and question number. The extractor includes checked coordinate repairs for misaligned table labels and preserves explanations continuing across pages.

## Validation and regeneration

These commands require Node.js 22 or later. The reliability tests start an in-process Valkey (Redis-compatible) server on a temporary loopback port and an in-process PostgreSQL engine (PGlite); no external service or credentials are required.

```powershell
npm ci
npm test
```

The ready-to-use website needs no npm dependencies. To regenerate the bank from the included PDF:

```powershell
npm run extract
```

To extract the original file instead:

```powershell
npm run extract -- '..\Ic 86 mcq (1).pdf'
```

Extraction validates the exact entry count, sequential source numbering, all five options, and answer-to-option matches. It writes [questions.js](./questions.js) and includes a local copy of the source as [source.pdf](./source.pdf).

## Paid-platform reliability layer (local only, not deployed)

The current static quiz does not use [server/](./server/). Do not deploy the existing public JS bank or source PDF as paid content. Server-side authorization, the quiz and payment transactions, a hosted notification provider, cloud resources and production load tests are still to be built.

Architecture diagrams (Mermaid sources with rendered SVGs) are in [docs/architecture/](./docs/architecture/): system architecture, request pipeline, design patterns, quiz save/Submit flow and notification flow.

| Module | Pattern | Contract |
| --- | --- | --- |
| [deadline.mjs](./server/deadline.mjs) | Timeout | `withDeadline` aborts the operation's signal and settles at the deadline even if the work ignores cancellation. |
| [bulkhead.mjs](./server/bulkhead.mjs) | Bulkhead | Caps concurrency with an optional bounded FIFO queue. A slot stays occupied until the real work settles, even after its caller times out. |
| [circuit-breaker.mjs](./server/circuit-breaker.mjs) | Circuit breaker | Rolling time window: opens on failure rate, slow-call rate, or consecutive failures. Open time doubles after each failed recovery (capped). Limited half-open probes; results from calls started before a state change are ignored. Local capacity rejections and caller cancellations never count; permanent errors count as healthy. |
| [token-bucket.mjs](./server/token-bucket.mjs) | Token bucket | Local bucket and an LRU-bounded keyed variant. |
| [load-shedder.mjs](./server/load-shedder.mjs) | Adaptive load shedding | Uses event-loop p99 delay. Sheds `low` first, then `normal`; never `critical`. |
| [retry.mjs](./server/retry.mjs) | Retry + budget | Capped exponential backoff with full jitter, honours `Retry-After`, stops on permanent errors. The retry budget keeps retries to a small share of traffic during outages. Use only with idempotent calls or idempotency keys. |
| [resilient-call.mjs](./server/resilient-call.mjs) | Decorator | Wraps any outbound dependency: provider quota, circuit breaker, deadline, bulkhead. A deadline hit while still queued becomes `PROVIDER_QUEUE_TIMEOUT` (not sent, not a provider failure). |
| [rate-limit.mjs](./server/rate-limit.mjs) | Admission pipeline | Cheapest rejection first: load shedder, local deny cache, full bulkhead, per-instance route bucket, then a per-user Redis token bucket (atomic Lua, Redis clock, `EVALSHA`). Keys are hash-tagged per user so Redis Cluster spreads load. Redis sits behind its own breaker; each route chooses `whenLimiterDown: "local"` (approximate per-instance limits) or `"reject"` (for example login). |
| [notifications.mjs](./server/notifications.mjs) | Factory, Strategy, Chain of responsibility | `factory.create(channel)` returns a sender. Channel strategies validate email, SMS (E.164) and push payloads. Ordered providers fail over **only** when the request provably never reached the previous provider; an ambiguous failure returns `unknown` with a `retrySafe` flag. Senders return `sent`, `rejected`, `retry` or `unknown` instead of throwing for delivery outcomes. |
| [outbox.mjs](./server/outbox.mjs) | Transactional outbox, Repository | Dispatcher claims leased jobs, sends with bounded concurrency, and records results fenced by the lease token. Backoff uses equal jitter and `Retry-After`; exhausted jobs are dead-lettered. Supports graceful drain and hard stop. Delivery is at least once; providers receive the stable delivery key. |
| [outbox-postgres.mjs](./server/outbox-postgres.mjs) | Repository | Schema, `enqueueNotification` (call inside the business transaction) and `FOR UPDATE SKIP LOCKED` claims. Due times and lease expiry use the database clock. Works with a node-postgres pool or PGlite through `query(text, params)`. |
| [errors.mjs](./server/errors.mjs) | Error contract | `ServiceError` carries status, code, `Retry-After`, `notSent` and `permanent`. `toHttpError` maps it to a response without leaking internal errors. |

[index.mjs](./server/index.mjs) re-exports the public API.

### Status codes

| Status | Code | Meaning for the client |
| --- | --- | --- |
| 429 | `RATE_LIMITED` | This user exceeded their quota. Wait for `Retry-After`. |
| 503 | `OVERLOADED`, `CAPACITY_EXHAUSTED`, `QUEUE_TIMEOUT` | The server protected itself. Retry later with the same idempotency key. |
| 503 | `LIMITER_UNAVAILABLE`, `CIRCUIT_OPEN` | A dependency is unavailable. Retry later. |
| 504 | `REQUEST_TIMEOUT`, `PROVIDER_TIMEOUT` | Deadline expired; the outcome may be unknown. Retry only with the same idempotency key. |

### Integrating with the future API

- Start the end-to-end deadline at ingress and pass its signal through session checks, admission and handlers. Keep limiter, DB connection, statement and provider timeouts inside that budget. A client timeout is not proof that a database commit failed.
- Pass a **server-verified account ID** (or a trusted edge-derived identity for public routes) as the principal. Never trust caller-supplied identity headers. Rate limits and timeouts do not prevent duplicate writes; quiz saves, Submit and order creation need idempotency keys.
- Mark quiz saves, Submit and payment webhooks `critical`; dashboards and login `normal`; reports and analytics `low`. Give each route its own bulkhead and the database its own connection budget per workload, behind PgBouncer.
- Use a private Redis or Valkey endpoint with `disableOfflineQueue: true`, a bounded `commandsQueueMaxLength` and connection timeouts. Redis holds only rate-limit counters, never quiz, payment or session truth. An already-sent command can still spend a token after a client timeout, and failover can briefly reset counters.
- Write the outbox row in the same transaction as the quiz result or payment entitlement, using a stable delivery key. Run the dispatcher in separate worker processes. Configure `leaseMs` to comfortably exceed the provider timeouts in a channel's chain (the dispatcher allows half the lease per send). Alert on dead letters, `unknown` rows and oldest pending age; purge old `sent` rows on a schedule.
- Circuit breakers and provider quotas are per process. For a provider-wide quota across many replicas, use a shared quota or a dedicated egress worker.

Suggested staging starting values, **not measured limits**: 2-second deadlines for answer and Submit, a 100 ms limiter sub-budget, 3-second provider timeouts, breaker `minimumCalls` 20 with a 50% failure-rate threshold over 10 seconds, and a 100 ms event-loop delay shedding threshold. Size burst, instance and in-flight limits from measured database capacity, then run ramp, spike, soak, failover and overload tests in staging before claiming any production traffic target.
