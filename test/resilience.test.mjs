import assert from "node:assert/strict";
import test from "node:test";
import {
  ServiceError, createBulkhead, createCircuitBreaker, createLoadShedder, createResilientCall,
  createRetryBudget, retry, toHttpError, withDeadline,
} from "../server/index.mjs";

const byCode = (code, status) => error => error?.code === code && (status === undefined || error.status === status);
const unavailable = () => new ServiceError(503, "PROVIDER_UNAVAILABLE", "Upstream is unavailable");
const never = signal => new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));

test("deadline aborts the operation's signal and settles even if the work ignores it", async () => {
  let observed;
  await assert.rejects(withDeadline(signal => {
    observed = signal;
    return new Promise(() => {});
  }, 10), byCode("REQUEST_TIMEOUT", 504));
  assert.equal(observed.aborted, true);
  const caller = new AbortController();
  const pending = withDeadline(never, 1000, { signal: caller.signal });
  const disconnected = new Error("Client disconnected");
  caller.abort(disconnected);
  await assert.rejects(pending, error => error === disconnected);
});

test("bulkhead queues bursts in FIFO order, times out waiters and drops aborted ones", async () => {
  const bulkhead = createBulkhead({ maxConcurrent: 1, maxQueue: 2, queueTimeoutMs: 50 });
  const order = [];
  const gate = Promise.withResolvers();
  const first = bulkhead.run(() => gate.promise.then(() => order.push(1)));
  const abandon = new AbortController();
  const second = bulkhead.run(() => order.push(2), { signal: abandon.signal });
  const third = bulkhead.run(() => order.push(3));
  await assert.rejects(bulkhead.run(() => order.push(4)), byCode("CAPACITY_EXHAUSTED", 503));
  assert.equal(bulkhead.isFull(), true);
  abandon.abort(new Error("Gone"));
  await assert.rejects(second, /Gone/);
  assert.deepEqual(bulkhead.stats(), { active: 1, queued: 1, maxConcurrent: 1, maxQueue: 2 });
  gate.resolve();
  await Promise.all([first, third]);
  assert.deepEqual(order, [1, 3]);
  assert.deepEqual(bulkhead.stats(), { active: 0, queued: 0, maxConcurrent: 1, maxQueue: 2 });

  const held = Promise.withResolvers();
  const busy = bulkhead.run(() => held.promise);
  await assert.rejects(bulkhead.run(() => {}), byCode("QUEUE_TIMEOUT", 503));
  held.resolve();
  await busy;
});

test("breaker opens on failure rate even when failures never repeat consecutively", async () => {
  let now = 0;
  const breaker = createCircuitBreaker({ minimumCalls: 10, failureRateThreshold: 0.5, consecutiveFailureThreshold: 100, clock: () => now });
  for (let i = 0; i < 10; i++) {
    now += 100;
    if (i % 2) await breaker.execute(async () => "ok");
    else await assert.rejects(breaker.execute(async () => { throw unavailable(); }));
  }
  assert.equal(breaker.state().state, "open");
  await assert.rejects(breaker.execute(() => assert.fail("Open circuit called dependency")), byCode("CIRCUIT_OPEN", 503));
});

test("breaker forgets failures that left the rolling window and ignores non-health errors", async () => {
  let now = 0;
  const breaker = createCircuitBreaker({ windowMs: 10_000, minimumCalls: 10, consecutiveFailureThreshold: 100, clock: () => now });
  for (let i = 0; i < 9; i++) await assert.rejects(breaker.execute(async () => { throw unavailable(); }));
  now = 11_000;
  await assert.rejects(breaker.execute(async () => { throw unavailable(); }));
  assert.equal(breaker.state().state, "closed");
  const invalid = Object.assign(new Error("Invalid recipient"), { permanent: true });
  const local = new ServiceError(503, "CAPACITY_EXHAUSTED", "Local slots full");
  for (let i = 0; i < 20; i++) {
    await assert.rejects(breaker.execute(async () => { throw invalid; }));
    await assert.rejects(breaker.execute(async () => { throw local; }));
  }
  assert.equal(breaker.state().state, "closed");
});

test("breaker opens on slow calls and on consecutive failures at low traffic", async () => {
  let now = 0;
  const slow = createCircuitBreaker({ minimumCalls: 4, slowCallMs: 100, slowCallRateThreshold: 0.75, clock: () => now });
  for (let i = 0; i < 4; i++) await slow.execute(async () => { now += 150; });
  assert.equal(slow.state().state, "open");
  const quiet = createCircuitBreaker({ minimumCalls: 100, consecutiveFailureThreshold: 3, clock: () => now });
  for (let i = 0; i < 3; i++) await assert.rejects(quiet.execute(async () => { throw unavailable(); }));
  assert.equal(quiet.state().state, "open");
});

test("open time backs off exponentially, admits limited probes, and ignores stale completions", async () => {
  let now = 0;
  const transitions = [];
  const breaker = createCircuitBreaker({
    consecutiveFailureThreshold: 1, openMs: 1000, maxOpenMs: 4000, clock: () => now,
    onStateChange: change => transitions.push(`${change.from}>${change.to}`),
  });
  const old = Promise.withResolvers();
  const oldCall = breaker.execute(() => old.promise);
  const fail = () => breaker.execute(async () => { throw unavailable(); });
  await assert.rejects(fail());
  old.resolve("late success");
  await oldCall;
  assert.equal(breaker.state().state, "open");
  now = 1000;
  await assert.rejects(fail());
  now = 2999;
  await assert.rejects(fail(), byCode("CIRCUIT_OPEN"));
  now = 3000;
  await assert.rejects(fail());
  assert.equal(breaker.state().retryAt, 7000);
  now = 7000;
  const probe = Promise.withResolvers();
  const recovering = breaker.execute(() => probe.promise);
  await assert.rejects(breaker.execute(() => assert.fail("Second probe")), byCode("CIRCUIT_OPEN"));
  probe.resolve("healthy");
  await recovering;
  assert.equal(breaker.state().state, "closed");
  await assert.rejects(fail());
  assert.equal(breaker.state().retryAt, 8000);
  assert.deepEqual(transitions.slice(0, 4), ["closed>open", "open>half-open", "half-open>open", "open>half-open"]);
});

test("resilient call holds the slot of a timed-out call, never counts queue waits as provider failures", async () => {
  const guard = createResilientCall({ name: "mailer", timeoutMs: 20, maxConcurrent: 1, maxQueue: 1, queueTimeoutMs: 1000, breaker: { consecutiveFailureThreshold: 2 } });
  const slow = Promise.withResolvers();
  const first = guard.call(() => slow.promise);
  const queued = guard.call(() => assert.fail("Queued call should time out first"));
  await assert.rejects(first, byCode("PROVIDER_TIMEOUT", 504));
  await assert.rejects(queued, error => error.code === "PROVIDER_QUEUE_TIMEOUT" && error.notSent === true);
  assert.equal(guard.health().state, "closed");
  assert.equal(guard.health().active, 1);
  slow.resolve();
  await slow.promise;
  assert.equal(await guard.call(() => "ok"), "ok");

  const throttled = createResilientCall({ name: "sms", timeoutMs: 100, maxConcurrent: 5, rate: { capacity: 1, refill: 1, windowMs: 60_000 } });
  assert.equal(await throttled.call(() => "sent"), "sent");
  await assert.rejects(throttled.call(() => assert.fail("Over quota")), error => error.code === "PROVIDER_THROTTLED" && error.notSent);
});

test("retry uses capped jittered backoff, honors Retry-After and stops on permanent errors", async () => {
  const delays = [];
  const sleep = async ms => { delays.push(ms); };
  let calls = 0;
  const result = await retry(async () => {
    if (++calls < 3) throw unavailable();
    return "ok";
  }, { maxAttempts: 3, baseDelayMs: 100, maxDelayMs: 1000, random: () => 1, sleep });
  assert.equal(result, "ok");
  assert.deepEqual(delays, [100, 200]);

  const hinted = new ServiceError(503, "PROVIDER_THROTTLED", "Busy", { retryAfterSeconds: 5 });
  calls = 0;
  await assert.rejects(retry(async () => { calls++; throw hinted; }, { maxDelayMs: 1000, sleep }), error => error === hinted);
  assert.equal(calls, 1);
  const invalid = Object.assign(new ServiceError(503, "PROVIDER_UNAVAILABLE", "Bad input"), { permanent: true });
  calls = 0;
  await assert.rejects(retry(async () => { calls++; throw invalid; }, { sleep }));
  assert.equal(calls, 1);
});

test("retry budget caps retries during an outage", async () => {
  const budget = createRetryBudget({ ratio: 0.1, minPerSecond: 1, maxTokens: 2, clock: () => 0 });
  let attempts = 0;
  for (let i = 0; i < 10; i++) {
    await assert.rejects(retry(async () => { attempts++; throw unavailable(); }, { maxAttempts: 3, budget, sleep: async () => {} }));
  }
  // Without a budget this would be 30 attempts. The 2 stored tokens allow 2 retries; later deposits
  // (9 x 0.1) never reach a whole token, so the outage adds only 2 extra calls.
  assert.equal(attempts, 12);
});

test("load shedder refuses low, then normal, but never critical work", () => {
  let delay = 0;
  const shedder = createLoadShedder({ maxDelayMs: 100, sampleMs: 60_000, measure: () => delay });
  try {
    shedder.sample();
    assert.equal(["low", "normal", "critical"].some(shedder.shouldShed), false);
    delay = 150;
    shedder.sample();
    assert.deepEqual(["low", "normal", "critical"].map(shedder.shouldShed), [true, false, false]);
    delay = 250;
    shedder.sample();
    assert.deepEqual(["low", "normal", "critical"].map(shedder.shouldShed), [true, true, false]);
    assert.throws(() => shedder.shouldShed("urgent"), /Unknown priority/);
  } finally {
    shedder.stop();
  }
});

test("HTTP mapping exposes status, code and Retry-After but hides internal errors", () => {
  assert.deepEqual(toHttpError(new ServiceError(429, "RATE_LIMITED", "Slow down", { retryAfterSeconds: 3 })), {
    status: 429, headers: { "Retry-After": "3" }, body: { error: { code: "RATE_LIMITED", message: "Slow down" } },
  });
  const internal = toHttpError(new Error("password=secret"));
  assert.equal(internal.status, 500);
  assert.doesNotMatch(JSON.stringify(internal), /secret/);
});
