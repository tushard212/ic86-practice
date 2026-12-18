import { ServiceError } from "./errors.mjs";
import { createResilientCall } from "./resilient-call.mjs";

const email = /^[^\s@]{1,64}@[^\s@]{1,255}\.[^\s@]{2,}$/;
const e164 = /^\+[1-9]\d{6,14}$/;
const text = (value, max) => typeof value === "string" && value.trim().length > 0 && value.length <= max;

// Strategy pattern: each channel owns its validation rules. Add a channel by adding a strategy.
export const channelStrategies = Object.freeze({
  email: Object.freeze({
    validate: message => !email.test(message?.to ?? "") ? "Invalid email recipient"
      : !text(message.subject, 200) ? "Email subject is required (max 200 characters)"
        : !text(message.body, 100_000) ? "Email body is required" : null,
  }),
  sms: Object.freeze({
    validate: message => !e164.test(message?.to ?? "") ? "SMS recipient must be an E.164 phone number"
      : !text(message.body, 1_000) ? "SMS body is required (max 1000 characters)" : null,
  }),
  push: Object.freeze({
    validate: message => !text(message?.to, 4_096) ? "Push device token is required"
      : !text(message.title, 200) ? "Push title is required (max 200 characters)"
        : !text(message.body, 4_000) ? "Push body is required" : null,
  }),
});

function createResilientProvider(id, { adapter, idempotent = false, ...policy }) {
  if (typeof adapter?.send !== "function") throw new TypeError(`Provider ${id} needs an adapter with send()`);
  const guarded = createResilientCall({ name: id, ...policy });
  return Object.freeze({
    id,
    idempotent,
    send: (message, { signal, deliveryKey }) => guarded.call(
      requestSignal => adapter.send(message, { signal: requestSignal, idempotencyKey: deliveryKey }),
      { signal },
    ),
    health: guarded.health,
  });
}

// Chain of responsibility over an ordered provider list. A provider is skipped only when the request
// provably never reached it; after an ambiguous failure, sending elsewhere could deliver twice.
function createChannelSender(channel, strategy, providers) {
  return Object.freeze({
    channel,
    async send({ deliveryKey, message } = {}, { signal, pinnedProviderId } = {}) {
      if (typeof deliveryKey !== "string" || !deliveryKey.trim() || deliveryKey.length > 200) {
        throw new TypeError("A stable delivery key is required");
      }
      const problem = strategy.validate(message);
      if (problem) return { status: "rejected", reason: problem, attempts: [] };
      const chain = pinnedProviderId ? providers.filter(provider => provider.id === pinnedProviderId) : providers;
      if (!chain.length) return { status: "rejected", reason: `Provider ${pinnedProviderId} is not configured for ${channel}`, attempts: [] };
      const attempts = [];
      let retryAfterMs = 0;
      for (const provider of chain) {
        try {
          const receipt = await provider.send(message, { signal, deliveryKey });
          return { status: "sent", providerId: provider.id, reference: receipt?.reference ?? null, attempts };
        } catch (error) {
          if (signal?.aborted) throw signal.reason;
          attempts.push({ providerId: provider.id, code: error?.code ?? "ERROR" });
          if (error?.permanent === true) {
            return { status: "rejected", providerId: provider.id, reason: error.message, attempts };
          }
          if (error?.notSent !== true) {
            return { status: "unknown", providerId: provider.id, retrySafe: provider.idempotent, reason: error?.message, attempts };
          }
          retryAfterMs = Math.max(retryAfterMs, (error.retryAfterSeconds ?? 0) * 1000);
        }
      }
      return { status: "retry", retryAfterMs, attempts };
    },
  });
}

// Factory pattern: callers ask for a channel and get a ready sender; providers, strategies and
// resilience policy stay hidden. Each provider has one breaker shared by every channel using it.
export function createNotificationFactory({ providers, channels, strategies = channelStrategies }) {
  const registered = new Map(Object.entries(providers).map(([id, spec]) => [id, createResilientProvider(id, spec)]));
  const senders = new Map();
  for (const [channel, providerIds] of Object.entries(channels)) {
    const strategy = strategies[channel];
    if (typeof strategy?.validate !== "function") throw new TypeError(`No strategy for channel ${channel}`);
    if (!Array.isArray(providerIds) || !providerIds.length || new Set(providerIds).size !== providerIds.length) {
      throw new TypeError(`Channel ${channel} needs a non-empty list of distinct providers`);
    }
    const chain = providerIds.map(id => {
      const provider = registered.get(id);
      if (!provider) throw new TypeError(`Unknown provider ${id} for channel ${channel}`);
      return provider;
    });
    senders.set(channel, createChannelSender(channel, strategy, chain));
  }
  if (!senders.size) throw new TypeError("Configure at least one notification channel");

  return Object.freeze({
    create(channel) {
      const sender = senders.get(channel);
      if (!sender) throw new ServiceError(503, "CHANNEL_UNAVAILABLE", `Notification channel ${channel} is not configured`);
      return sender;
    },
    health: () => Object.fromEntries([...registered].map(([id, provider]) => [id, provider.health()])),
  });
}
