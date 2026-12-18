import { randomUUID } from "node:crypto";
import { abortableSleep, withDeadline } from "./deadline.mjs";
import { ServiceError, positiveInteger } from "./errors.mjs";

const clip = value => (value == null ? null : String(value).slice(0, 1_000));

// Transactional-outbox dispatcher. Delivery is at least once: a crash after a provider accepts a
// message but before completion is recorded can resend it, so providers receive a stable delivery key.
// Every state change is fenced by the lease token, so a slow worker cannot overwrite a newer lease.
export function createOutboxDispatcher({
  repository, factory, workerId = randomUUID(), batchSize = 20, leaseMs = 60_000, concurrency = 5,
  maxAttempts = 8, baseDelayMs = 1_000, maxDelayMs = 15 * 60_000, idleDelayMs = 1_000,
  random = Math.random, logger = console,
}) {
  for (const name of ["claim", "complete", "reschedule", "deadLetter", "markUnknown"]) {
    if (typeof repository?.[name] !== "function") throw new TypeError(`repository.${name} is required`);
  }
  if (typeof factory?.create !== "function") throw new TypeError("A notification factory is required");
  for (const [value, label] of [[batchSize, "batchSize"], [leaseMs, "leaseMs"], [concurrency, "concurrency"],
    [maxAttempts, "maxAttempts"], [baseDelayMs, "baseDelayMs"], [maxDelayMs, "maxDelayMs"], [idleDelayMs, "idleDelayMs"]]) {
    positiveInteger(value, label);
  }
  if (leaseMs < 2_000) throw new RangeError("leaseMs must be at least 2000");
  // Finish each send well before the lease can expire and another worker can claim the job.
  const sendBudgetMs = Math.floor(leaseMs / 2);

  // Equal jitter: spreads retries out while guaranteeing at least half of the backoff.
  function backoff(attempts, hintedMs = 0) {
    const capped = Math.min(maxDelayMs, baseDelayMs * 2 ** Math.max(0, attempts - 1));
    return Math.max(hintedMs, Math.ceil(capped / 2 + random() * capped / 2));
  }

  async function deliver(job, signal) {
    const timeoutError = new ServiceError(504, "DELIVERY_TIMEOUT", "Delivery exceeded the lease budget");
    try {
      const sender = factory.create(job.channel);
      return await withDeadline(requestSignal => sender.send(
        { deliveryKey: job.deliveryKey, message: job.payload },
        { signal: requestSignal, pinnedProviderId: job.pinnedProviderId ?? undefined },
      ), sendBudgetMs, { signal, timeoutError });
    } catch (error) {
      if (signal?.aborted) return null;
      if (error === timeoutError) return { status: "unknown", retrySafe: false, reason: error.message };
      if (error instanceof TypeError) return { status: "rejected", reason: error.message };
      return { status: "retry", retryAfterMs: (error?.retryAfterSeconds ?? 0) * 1000, reason: error?.code ?? error?.message };
    }
  }

  async function settle(job, result) {
    const fenced = ok => (ok ? null : "fenced");
    switch (result.status) {
      case "sent":
        return fenced(await repository.complete(job, { providerId: result.providerId, reference: result.reference ?? null })) ?? "sent";
      case "rejected":
        return fenced(await repository.deadLetter(job, { reason: clip(result.reason) })) ?? "deadLettered";
      case "unknown":
        if (result.retrySafe && job.attempts < maxAttempts) {
          return fenced(await repository.reschedule(job, {
            delayMs: backoff(job.attempts), pinnedProviderId: result.providerId, lastError: clip(result.reason),
          })) ?? "retried";
        }
        return fenced(await repository.markUnknown(job, { providerId: result.providerId ?? null, reason: clip(result.reason) })) ?? "unknown";
      default: {
        const reason = clip(result.reason ?? result.attempts?.map(attempt => `${attempt.providerId}:${attempt.code}`).join(", "));
        if (job.attempts >= maxAttempts) {
          return fenced(await repository.deadLetter(job, { reason: `Attempts exhausted: ${reason ?? "unknown error"}` })) ?? "deadLettered";
        }
        return fenced(await repository.reschedule(job, {
          delayMs: backoff(job.attempts, result.retryAfterMs), pinnedProviderId: job.pinnedProviderId ?? null, lastError: reason,
        })) ?? "retried";
      }
    }
  }

  async function runOnce({ signal } = {}) {
    const jobs = await repository.claim({ workerId, limit: batchSize, leaseMs });
    const summary = { claimed: jobs.length, sent: 0, retried: 0, deadLettered: 0, unknown: 0, fenced: 0, abandoned: 0, errors: 0 };
    let next = 0;
    await Promise.all(Array.from({ length: Math.min(concurrency, jobs.length) }, async () => {
      while (next < jobs.length) {
        const job = jobs[next++];
        try {
          const result = await deliver(job, signal);
          summary[result ? await settle(job, result) : "abandoned"]++;
        } catch (error) {
          // The lease expires and another worker retries. Never log the payload: it holds personal data.
          summary.errors++;
          logger.error?.("Outbox job could not be settled", { id: job.id, error: error?.message });
        }
      }
    }));
    return summary;
  }

  let running = null;

  function start() {
    if (running) throw new Error("Dispatcher is already running");
    const current = { stopping: false, hardStop: new AbortController(), wake: new AbortController() };
    current.loop = (async () => {
      let failures = 0;
      while (!current.stopping) {
        try {
          const summary = await runOnce({ signal: current.hardStop.signal });
          failures = 0;
          if (summary.claimed < batchSize) await abortableSleep(idleDelayMs, current.wake.signal);
        } catch (error) {
          if (current.stopping) break;
          failures++;
          logger.error?.("Outbox poll failed", { error: error?.message });
          await abortableSleep(backoff(failures), current.wake.signal).catch(() => {});
        }
      }
    })();
    running = current;
  }

  // Graceful shutdown: stop claiming, let in-flight sends finish within graceMs, then abort them.
  async function stop({ graceMs = 10_000 } = {}) {
    const current = running;
    if (!current) return;
    current.stopping = true;
    current.wake.abort();
    const timer = setTimeout(() => current.hardStop.abort(new Error("Dispatcher stopped")), graceMs);
    try {
      await current.loop;
    } finally {
      clearTimeout(timer);
      running = null;
    }
  }

  return Object.freeze({ runOnce, start, stop });
}

// Reference implementation of the repository contract, used by tests and local development.
export function createMemoryOutboxRepository({ clock = Date.now } = {}) {
  const rows = new Map();
  let sequence = 0;
  const owned = job => {
    const row = rows.get(job.id);
    return row?.status === "leased" && row.leaseToken === job.leaseToken ? row : null;
  };
  const release = { leaseToken: null, leaseOwner: null, leaseExpiresAt: null };
  const update = (job, changes) => {
    const row = owned(job);
    if (!row) return false;
    Object.assign(row, release, changes);
    return true;
  };
  return Object.freeze({
    async enqueue({ deliveryKey, channel, payload, delayMs = 0 }) {
      for (const row of rows.values()) if (row.deliveryKey === deliveryKey) return { id: row.id, created: false };
      const id = ++sequence;
      rows.set(id, {
        id, deliveryKey, channel, payload: structuredClone(payload), status: "pending", attempts: 0,
        availableAt: clock() + delayMs, ...release, pinnedProviderId: null, providerId: null, reference: null, lastError: null,
      });
      return { id, created: true };
    },
    async claim({ workerId, limit, leaseMs }) {
      const now = clock();
      return [...rows.values()]
        .filter(row => (row.status === "pending" && row.availableAt <= now) || (row.status === "leased" && row.leaseExpiresAt <= now))
        .sort((a, b) => a.availableAt - b.availableAt || a.id - b.id)
        .slice(0, limit)
        .map(row => {
          Object.assign(row, { status: "leased", leaseToken: randomUUID(), leaseOwner: workerId, leaseExpiresAt: now + leaseMs, attempts: row.attempts + 1 });
          const { id, deliveryKey, channel, payload, attempts, leaseToken, pinnedProviderId } = row;
          return { id, deliveryKey, channel, payload: structuredClone(payload), attempts, leaseToken, pinnedProviderId };
        });
    },
    complete: async (job, { providerId, reference }) => update(job, { status: "sent", providerId, reference, lastError: null }),
    reschedule: async (job, { delayMs, lastError = null, pinnedProviderId = null }) =>
      update(job, { status: "pending", availableAt: clock() + delayMs, lastError, pinnedProviderId }),
    deadLetter: async (job, { reason }) => update(job, { status: "dead", lastError: reason }),
    markUnknown: async (job, { providerId, reason }) => update(job, { status: "unknown", providerId, lastError: reason }),
    get: id => (rows.has(id) ? structuredClone(rows.get(id)) : null),
  });
}
