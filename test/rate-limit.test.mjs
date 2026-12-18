import assert from "node:assert/strict";
import { createServer } from "node:net";
import test from "node:test";
import { createClient } from "redis";
import { ValkeyServer } from "valkey-wasm";
import { createRequestAdmission } from "../server/index.mjs";

const byCode = (code, status) => error => error?.code === code && error.status === status;
const route = overrides => ({
  perPrincipal: { capacity: 3, refill: 1, windowMs: 60_000 },
  perInstance: { capacity: 1_000, refill: 1_000, windowMs: 1_000 },
  maxConcurrent: 100,
  timeoutMs: 4_000,
  limiterTimeoutMs: 2_500,
  ...overrides,
});

async function localValkey(t) {
  const reservation = createServer();
  await new Promise((resolve, reject) => reservation.once("error", reject).listen(0, "127.0.0.1", resolve));
  const { port } = reservation.address();
  await new Promise((resolve, reject) => reservation.close(error => error ? reject(error) : resolve()));
  const server = new ValkeyServer({ port, host: "127.0.0.1" });
  t.after(() => server.stop());
  await server.start();
  return async () => {
    const client = createClient({
      url: `redis://127.0.0.1:${port}`,
      disableOfflineQueue: true,
      commandsQueueMaxLength: 500,
      socket: { connectTimeout: 2_000, reconnectStrategy: false },
    });
    client.on("error", error => t.diagnostic(error.message));
    t.after(() => { if (client.isOpen) client.destroy(); });
    await client.connect();
    return client;
  };
}

// A stand-in for node-redis whose behaviour each test controls.
function fakeRedis(handler) {
  const calls = { evalSha: 0, eval: 0 };
  return {
    calls,
    withCommandOptions: ({ abortSignal }) => ({
      evalSha: (...args) => { calls.evalSha++; return handler("evalSha", abortSignal, ...args); },
      eval: (...args) => { calls.eval++; return handler("eval", abortSignal, ...args); },
    }),
  };
}

test("parallel requests through two API replicas share each user's quota in Redis", { timeout: 20_000 }, async t => {
  const connect = await localValkey(t);
  const clients = await Promise.all([connect(), connect()]);
  const replicas = clients.map(redis => createRequestAdmission({
    redis, namespace: "ic86", routes: { answer: route(), submit: route() },
  }));
  const burst = (path, user, count) => Promise.allSettled(Array.from({ length: count }, (_, index) =>
    replicas[index % 2].admit(path, user, () => index % 2)));

  const learner = await burst("answer", "user-1", 40);
  assert.equal(learner.filter(result => result.status === "fulfilled").length, 3);
  for (const result of learner.filter(result => result.status === "rejected")) {
    assert.ok(byCode("RATE_LIMITED", 429)(result.reason), result.reason?.stack);
    assert.ok(result.reason.retryAfterSeconds >= 1);
  }
  const other = await burst("answer", "user-2", 10);
  assert.equal(other.filter(result => result.status === "fulfilled").length, 3);
  assert.equal(await replicas[1].admit("submit", "user-1", () => "separate route quota"), "separate route quota");
  // Keys are hash-tagged per user, so a Redis Cluster spreads users across shards.
  const keys = await clients[0].keys("ic86:answer:*");
  assert.equal(keys.length, 2);
  assert.ok(keys.every(key => /^ic86:answer:\{[0-9a-f]{64}\}$/.test(key)));
});

test("per-instance route bucket and load shedder reject cheaply without touching Redis", async () => {
  const redis = fakeRedis(async () => [1, 0]);
  const admission = createRequestAdmission({
    redis, namespace: "ic86",
    loadShedder: { shouldShed: priority => priority === "low" },
    routes: {
      reports: route({ priority: "low" }),
      dashboard: route({ perInstance: { capacity: 2, refill: 1, windowMs: 60_000 } }),
    },
  });
  await assert.rejects(admission.admit("reports", "user-1", () => assert.fail("Shed work ran")), byCode("OVERLOADED", 503));
  assert.equal(redis.calls.evalSha, 0);
  await admission.admit("dashboard", "user-1", () => {});
  await admission.admit("dashboard", "user-2", () => {});
  await assert.rejects(admission.admit("dashboard", "user-3", () => assert.fail("Over instance limit")), byCode("OVERLOADED", 503));
  assert.equal(redis.calls.evalSha, 2);
});

test("denied users are remembered locally, so abusive retries stop reaching Redis", async () => {
  let now = 0;
  const redis = fakeRedis(async () => [0, 5_000]);
  const admission = createRequestAdmission({ redis, namespace: "ic86", routes: { answer: route() }, clock: () => now });
  await assert.rejects(admission.admit("answer", "spammer", () => {}), byCode("RATE_LIMITED", 429));
  for (let i = 0; i < 50; i++) await assert.rejects(admission.admit("answer", "spammer", () => {}), byCode("RATE_LIMITED", 429));
  assert.equal(redis.calls.evalSha, 1);
  now = 5_001;
  await assert.rejects(admission.admit("answer", "spammer", () => {}), byCode("RATE_LIMITED", 429));
  assert.equal(redis.calls.evalSha, 2);
});

test("a slow or failed Redis opens the limiter breaker; routes degrade to local limits or reject", async () => {
  let now = 0;
  let healthy = false;
  const redis = fakeRedis((method, signal) => healthy ? Promise.resolve([1, 0])
    : new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true })));
  const admission = createRequestAdmission({
    redis, namespace: "ic86", clock: () => now,
    redisBreaker: { consecutiveFailureThreshold: 2, openMs: 1_000 },
    routes: {
      answer: route({ limiterTimeoutMs: 20, whenLimiterDown: "local" }),
      login: route({ limiterTimeoutMs: 20, whenLimiterDown: "reject" }),
    },
  });
  assert.equal(await admission.admit("answer", "user-1", () => "degraded but served"), "degraded but served");
  await assert.rejects(admission.admit("login", "user-1", () => assert.fail("Unlimited login")), byCode("LIMITER_UNAVAILABLE", 503));
  assert.equal(admission.health().limiter.state, "open");
  const redisCalls = redis.calls.evalSha;

  // Open breaker: no Redis calls, no timeout waits. The local per-user fallback still limits.
  assert.equal(await admission.admit("answer", "user-1", () => "ok"), "ok");
  assert.equal(await admission.admit("answer", "user-1", () => "ok"), "ok");
  await assert.rejects(admission.admit("answer", "user-1", () => {}), byCode("RATE_LIMITED", 429));
  assert.equal(redis.calls.evalSha, redisCalls);

  healthy = true;
  now = 1_000;
  assert.equal(await admission.admit("answer", "user-2", () => "recovered"), "recovered");
  assert.equal(admission.health().limiter.state, "closed");
  assert.equal(redis.calls.evalSha, redisCalls + 1);
});

test("handler concurrency is bounded per route and a full route fails before calling Redis", async () => {
  const redis = fakeRedis(async () => [1, 0]);
  const admission = createRequestAdmission({ redis, namespace: "ic86", routes: { submit: route({ maxConcurrent: 1 }) } });
  const release = Promise.withResolvers();
  const started = Promise.withResolvers();
  const running = admission.admit("submit", "user-1", () => {
    started.resolve();
    return release.promise;
  });
  await started.promise;
  await assert.rejects(admission.admit("submit", "user-2", () => assert.fail("Over capacity")), byCode("CAPACITY_EXHAUSTED", 503));
  assert.equal(redis.calls.evalSha, 1);
  release.resolve("saved");
  assert.equal(await running, "saved");
});
