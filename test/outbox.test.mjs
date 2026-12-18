import assert from "node:assert/strict";
import test from "node:test";
import { PGlite } from "@electric-sql/pglite";
import {
  createMemoryOutboxRepository, createNotificationFactory, createOutboxDispatcher,
  createPostgresOutboxRepository, enqueueNotification, outboxSchema,
} from "../server/index.mjs";

const email = { to: "learner@example.com", subject: "Result", body: "41 / 50" };
const silent = { error() {} };

// A factory double whose sender returns whatever each test decides.
function scriptedFactory(decide) {
  const calls = [];
  return {
    calls,
    create: () => ({ send: async (notification, options) => { calls.push({ notification, options }); return decide(notification, options); } }),
  };
}

test("dispatcher sends due jobs and records the provider receipt", async () => {
  const repository = createMemoryOutboxRepository();
  const { id } = await repository.enqueue({ deliveryKey: "result-1", channel: "email", payload: email });
  assert.deepEqual(await repository.enqueue({ deliveryKey: "result-1", channel: "email", payload: email }), { id, created: false });
  const factory = scriptedFactory(() => ({ status: "sent", providerId: "mailer", reference: "m-1" }));
  const summary = await createOutboxDispatcher({ repository, factory, logger: silent }).runOnce();
  assert.equal(summary.claimed, 1);
  assert.equal(summary.sent, 1);
  assert.equal(factory.calls[0].notification.deliveryKey, "result-1");
  assert.deepEqual(factory.calls[0].notification.message, email);
  const row = repository.get(id);
  assert.equal(row.status, "sent");
  assert.equal(row.reference, "m-1");
  assert.equal(row.leaseToken, null);
});

test("transient failures back off with jitter, honor Retry-After, then dead-letter", async () => {
  let now = 0;
  const repository = createMemoryOutboxRepository({ clock: () => now });
  const { id } = await repository.enqueue({ deliveryKey: "k", channel: "email", payload: email });
  const factory = scriptedFactory(() => ({ status: "retry", retryAfterMs: 0, attempts: [{ providerId: "mailer", code: "CIRCUIT_OPEN" }] }));
  const dispatcher = createOutboxDispatcher({ repository, factory, maxAttempts: 3, baseDelayMs: 1_000, random: () => 0, logger: silent });
  assert.equal((await dispatcher.runOnce()).retried, 1);
  assert.equal(repository.get(id).availableAt, 500);
  assert.equal(repository.get(id).lastError, "mailer:CIRCUIT_OPEN");
  assert.equal((await dispatcher.runOnce()).claimed, 0);
  now = 500;
  await dispatcher.runOnce();
  assert.equal(repository.get(id).availableAt, 1_500);
  now = 1_500;
  assert.equal((await dispatcher.runOnce()).deadLettered, 1);
  assert.equal(repository.get(id).status, "dead");
  assert.match(repository.get(id).lastError, /^Attempts exhausted/);

  const hinted = createMemoryOutboxRepository({ clock: () => 0 });
  const job = await hinted.enqueue({ deliveryKey: "h", channel: "email", payload: email });
  await createOutboxDispatcher({ repository: hinted, factory: scriptedFactory(() => ({ status: "retry", retryAfterMs: 30_000 })), random: () => 0, logger: silent }).runOnce();
  assert.equal(hinted.get(job.id).availableAt, 30_000);
});

test("unknown outcomes are reconciled, or retried only on the same idempotent provider", async () => {
  let now = 0;
  const repository = createMemoryOutboxRepository({ clock: () => now });
  const unsafe = await repository.enqueue({ deliveryKey: "unsafe", channel: "email", payload: email });
  const safe = await repository.enqueue({ deliveryKey: "safe", channel: "sms", payload: email });
  const factory = scriptedFactory(notification => notification.deliveryKey === "unsafe"
    ? { status: "unknown", providerId: "mailer", retrySafe: false, reason: "timeout" }
    : { status: "unknown", providerId: "sms-a", retrySafe: true, reason: "reset" });
  const dispatcher = createOutboxDispatcher({ repository, factory, random: () => 0, logger: silent });
  await dispatcher.runOnce();
  assert.equal(repository.get(unsafe.id).status, "unknown");
  assert.equal(repository.get(safe.id).status, "pending");
  assert.equal(repository.get(safe.id).pinnedProviderId, "sms-a");
  now = 10_000;
  await dispatcher.runOnce();
  assert.equal(factory.calls.at(-1).options.pinnedProviderId, "sms-a");
});

test("a worker whose lease expired cannot overwrite the job after another worker re-leases it", async () => {
  let now = 0;
  const repository = createMemoryOutboxRepository({ clock: () => now });
  const { id } = await repository.enqueue({ deliveryKey: "k", channel: "email", payload: email });
  const slow = Promise.withResolvers();
  const started = Promise.withResolvers();
  const workerA = createOutboxDispatcher({
    repository, leaseMs: 10_000, logger: silent,
    factory: scriptedFactory(() => { started.resolve(); return slow.promise; }),
  });
  const runA = workerA.runOnce();
  await started.promise;
  now = 10_000;
  const workerB = createOutboxDispatcher({ repository, logger: silent, factory: scriptedFactory(() => ({ status: "sent", providerId: "b", reference: "b-1" })) });
  assert.equal((await workerB.runOnce()).sent, 1);
  slow.resolve({ status: "rejected", reason: "late" });
  assert.equal((await runA).fenced, 1);
  assert.equal(repository.get(id).status, "sent");
  assert.equal(repository.get(id).attempts, 2);
});

test("graceful stop drains in-flight sends; a hard stop abandons them to lease expiry", async () => {
  const repository = createMemoryOutboxRepository();
  const graceful = await repository.enqueue({ deliveryKey: "g", channel: "email", payload: email });
  const dispatcher = createOutboxDispatcher({
    repository, idleDelayMs: 60_000, logger: silent,
    factory: scriptedFactory(async () => {
      await new Promise(resolve => setTimeout(resolve, 30));
      return { status: "sent", providerId: "mailer" };
    }),
  });
  dispatcher.start();
  assert.throws(() => dispatcher.start(), /already running/);
  await new Promise(resolve => setTimeout(resolve, 5));
  await dispatcher.stop({ graceMs: 1_000 });
  assert.equal(repository.get(graceful.id).status, "sent");

  const stuck = await repository.enqueue({ deliveryKey: "s", channel: "email", payload: email });
  const hung = createOutboxDispatcher({
    repository, idleDelayMs: 60_000, logger: silent,
    factory: scriptedFactory((_, { signal }) => new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason)))),
  });
  hung.start();
  await new Promise(resolve => setTimeout(resolve, 5));
  await hung.stop({ graceMs: 20 });
  assert.equal(repository.get(stuck.id).status, "leased");
});

async function postgres(t) {
  const db = new PGlite();
  t.after(() => db.close());
  await db.exec(outboxSchema);
  await db.exec("CREATE TABLE quiz_results (id serial PRIMARY KEY, learner text NOT NULL)");
  return { db, query: (text, params) => db.query(text, params) };
}

const count = async (db, table) => (await db.query(`SELECT count(*)::int AS n FROM ${table}`)).rows[0].n;

test("Postgres outbox row commits or rolls back with the business change and dedupes by key", async t => {
  const { db, query } = await postgres(t);
  await assert.rejects(db.transaction(async tx => {
    await tx.query("INSERT INTO quiz_results (learner) VALUES ($1)", ["u1"]);
    await enqueueNotification((text, params) => tx.query(text, params), { deliveryKey: "result-1", channel: "email", payload: email });
    throw new Error("Submit failed after enqueue");
  }), /Submit failed/);
  assert.equal(await count(db, "quiz_results"), 0);
  assert.equal(await count(db, "notification_outbox"), 0);

  await db.transaction(async tx => {
    await tx.query("INSERT INTO quiz_results (learner) VALUES ($1)", ["u1"]);
    assert.equal((await enqueueNotification((text, params) => tx.query(text, params), { deliveryKey: "result-1", channel: "email", payload: email })).created, true);
  });
  assert.equal((await enqueueNotification(query, { deliveryKey: "result-1", channel: "email", payload: email })).created, false);
  assert.equal(await count(db, "notification_outbox"), 1);
});

test("Postgres leases are exclusive, expire on the DB clock and fence stale workers", async t => {
  const { db, query } = await postgres(t);
  const repository = createPostgresOutboxRepository({ query });
  await enqueueNotification(query, { deliveryKey: "k1", channel: "email", payload: email });
  const [first] = await repository.claim({ workerId: "a", limit: 10, leaseMs: 60_000 });
  assert.equal(first.attempts, 1);
  assert.deepEqual(first.payload, email);
  assert.deepEqual(await repository.claim({ workerId: "b", limit: 10, leaseMs: 60_000 }), []);

  await db.query("UPDATE notification_outbox SET lease_expires_at = now() - interval '1 second'");
  const [second] = await repository.claim({ workerId: "b", limit: 10, leaseMs: 60_000 });
  assert.equal(second.attempts, 2);
  assert.notEqual(second.leaseToken, first.leaseToken);
  assert.equal(await repository.complete(first, { providerId: "a", reference: "stale" }), false);
  assert.equal(await repository.complete(second, { providerId: "b", reference: "fresh" }), true);
  const { rows: [row] } = await db.query("SELECT status, provider_reference, lease_token FROM notification_outbox");
  assert.deepEqual(row, { status: "sent", provider_reference: "fresh", lease_token: null });

  await enqueueNotification(query, { deliveryKey: "k2", channel: "sms", payload: email });
  const [job] = await repository.claim({ workerId: "a", limit: 10, leaseMs: 60_000 });
  assert.equal(await repository.reschedule(job, { delayMs: 60_000, lastError: "busy", pinnedProviderId: "sms-a" }), true);
  assert.deepEqual(await repository.claim({ workerId: "a", limit: 10, leaseMs: 60_000 }), []);
  await db.query("UPDATE notification_outbox SET available_at = now() WHERE delivery_key = 'k2'");
  const [retried] = await repository.claim({ workerId: "a", limit: 10, leaseMs: 60_000 });
  assert.equal(retried.pinnedProviderId, "sms-a");
  assert.equal(await repository.markUnknown(retried, { providerId: "sms-a", reason: "timeout" }), true);
  assert.equal(await repository.deadLetter(retried, { reason: "too late" }), false);
});

test("dispatcher with the Postgres repository and the real factory delivers every queued job once", async t => {
  const { db, query } = await postgres(t);
  const delivered = [];
  const factory = createNotificationFactory({
    providers: { mailer: { adapter: { send: async (message, { idempotencyKey }) => { delivered.push(idempotencyKey); return { reference: `ref-${idempotencyKey}` }; } }, timeoutMs: 1_000, maxConcurrent: 2 } },
    channels: { email: ["mailer"] },
  });
  for (let i = 1; i <= 5; i++) await enqueueNotification(query, { deliveryKey: `result-${i}`, channel: "email", payload: email });
  const dispatcher = createOutboxDispatcher({ repository: createPostgresOutboxRepository({ query }), factory, batchSize: 3, concurrency: 2, logger: silent });
  assert.equal((await dispatcher.runOnce()).sent, 3);
  assert.equal((await dispatcher.runOnce()).sent, 2);
  assert.equal((await dispatcher.runOnce()).claimed, 0);
  assert.deepEqual(delivered.sort(), ["result-1", "result-2", "result-3", "result-4", "result-5"]);
  assert.equal((await db.query("SELECT count(*)::int AS n FROM notification_outbox WHERE status = 'sent'")).rows[0].n, 5);
});
