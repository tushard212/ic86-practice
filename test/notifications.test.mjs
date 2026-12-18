import assert from "node:assert/strict";
import test from "node:test";
import { ServiceError, createNotificationFactory } from "../server/index.mjs";

const policy = { timeoutMs: 100, maxConcurrent: 5, breaker: { consecutiveFailureThreshold: 1, openMs: 60_000 } };
const email = { to: "learner@example.com", subject: "Your IC 86 result", body: "You scored 41 / 50." };
const refused = () => new ServiceError(503, "PROVIDER_UNAVAILABLE", "Provider refused before accepting", { notSent: true });

function recordingAdapter(behaviour = () => ({ reference: "ref" })) {
  const calls = [];
  return { calls, send: async (message, options) => { calls.push({ message, idempotencyKey: options.idempotencyKey }); return behaviour(options); } };
}

test("factory creates channel senders, validates per channel and forwards the delivery key", async () => {
  const mailer = recordingAdapter(() => ({ reference: "mail-1" }));
  const factory = createNotificationFactory({ providers: { mailer: { adapter: mailer, ...policy } }, channels: { email: ["mailer"] } });
  assert.throws(() => factory.create("sms"), error => error.code === "CHANNEL_UNAVAILABLE");
  const sender = factory.create("email");
  assert.equal(sender, factory.create("email"));
  assert.deepEqual(await sender.send({ deliveryKey: "result-7", message: { ...email, to: "not-an-address" } }),
    { status: "rejected", reason: "Invalid email recipient", attempts: [] });
  assert.equal(mailer.calls.length, 0);
  await assert.rejects(sender.send({ message: email }), /stable delivery key/);
  assert.deepEqual(await sender.send({ deliveryKey: "result-7", message: email }),
    { status: "sent", providerId: "mailer", reference: "mail-1", attempts: [] });
  assert.deepEqual(mailer.calls, [{ message: email, idempotencyKey: "result-7" }]);
  assert.throws(() => createNotificationFactory({ providers: { mailer: { adapter: mailer, ...policy } }, channels: { fax: ["mailer"] } }), /No strategy/);
  assert.throws(() => createNotificationFactory({ providers: {}, channels: { email: ["missing"] } }), /Unknown provider/);
});

test("fails over only when the primary provably did not send, and skips an open primary", async () => {
  const primary = recordingAdapter(() => { throw refused(); });
  const backup = recordingAdapter(() => ({ reference: "backup-1" }));
  const factory = createNotificationFactory({
    providers: { primary: { adapter: primary, ...policy }, backup: { adapter: backup, ...policy } },
    channels: { email: ["primary", "backup"] },
  });
  const sender = factory.create("email");
  const first = await sender.send({ deliveryKey: "k1", message: email });
  assert.equal(first.status, "sent");
  assert.equal(first.providerId, "backup");
  assert.deepEqual(first.attempts, [{ providerId: "primary", code: "PROVIDER_UNAVAILABLE" }]);
  assert.equal(factory.health().primary.state, "open");
  const second = await sender.send({ deliveryKey: "k2", message: email });
  assert.deepEqual(second.attempts, [{ providerId: "primary", code: "CIRCUIT_OPEN" }]);
  assert.equal(primary.calls.length, 1);
  assert.equal(backup.calls.length, 2);
});

test("an ambiguous failure never fails over; it reports unknown and whether a retry is safe", async () => {
  const backup = recordingAdapter();
  const providers = {
    reset: { adapter: recordingAdapter(() => { throw Object.assign(new Error("socket hang up"), { code: "ECONNRESET" }); }), ...policy, idempotent: true },
    hung: { adapter: { send: (_, { signal }) => new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason))) }, ...policy, timeoutMs: 20 },
    backup: { adapter: backup, ...policy },
  };
  const factory = createNotificationFactory({ providers, channels: { email: ["reset", "backup"], sms: ["hung", "backup"] } });
  assert.deepEqual(await factory.create("email").send({ deliveryKey: "k1", message: email }), {
    status: "unknown", providerId: "reset", retrySafe: true, reason: "socket hang up",
    attempts: [{ providerId: "reset", code: "ECONNRESET" }],
  });
  const sms = await factory.create("sms").send({ deliveryKey: "k2", message: { to: "+919800000000", body: "Result ready" } });
  assert.equal(sms.status, "unknown");
  assert.equal(sms.retrySafe, false);
  assert.deepEqual(sms.attempts, [{ providerId: "hung", code: "PROVIDER_TIMEOUT" }]);
  assert.equal(backup.calls.length, 0);
});

test("permanent errors stop the chain, pinned retries use one provider, exhausted chains ask for a retry", async () => {
  const invalid = recordingAdapter(() => { throw Object.assign(new Error("Mailbox does not exist"), { permanent: true }); });
  const backup = recordingAdapter(() => ({ reference: "b" }));
  const throttled = recordingAdapter(() => { throw new ServiceError(503, "PROVIDER_THROTTLED", "Slow down", { notSent: true, retryAfterSeconds: 30 }); });
  const factory = createNotificationFactory({
    providers: { invalid: { adapter: invalid, ...policy }, backup: { adapter: backup, ...policy }, throttled: { adapter: throttled, ...policy, breaker: { consecutiveFailureThreshold: 10 } } },
    channels: { email: ["invalid", "backup"], push: ["throttled"] },
  });
  const rejected = await factory.create("email").send({ deliveryKey: "k1", message: email });
  assert.equal(rejected.status, "rejected");
  assert.equal(backup.calls.length, 0);
  const pinned = await factory.create("email").send({ deliveryKey: "k2", message: email }, { pinnedProviderId: "backup" });
  assert.equal(pinned.providerId, "backup");
  assert.equal(invalid.calls.length, 1);
  const retry = await factory.create("push").send({ deliveryKey: "k3", message: { to: "device-token", title: "Result", body: "Ready" } });
  assert.deepEqual(retry, { status: "retry", retryAfterMs: 30_000, attempts: [{ providerId: "throttled", code: "PROVIDER_THROTTLED" }] });
});
