import { createHash } from "node:crypto";
import { createBulkhead } from "./bulkhead.mjs";
import { createCircuitBreaker } from "./circuit-breaker.mjs";
import { withDeadline } from "./deadline.mjs";
import { ServiceError, positiveInteger, retryAfterSeconds } from "./errors.mjs";
import { assertPriority } from "./load-shedder.mjs";
import { createKeyedTokenBuckets, createTokenBucket } from "./token-bucket.mjs";

// One key per principal, executed atomically with the Redis clock. Keys are hash-tagged by
// principal, so in Redis Cluster users spread across shards instead of one hot slot per route.
const consumeScript = `
local time = redis.call('TIME')
local now = tonumber(time[1]) * 1000 + math.floor(tonumber(time[2]) / 1000)
local capacity = tonumber(ARGV[1])
local rate = tonumber(ARGV[2]) / tonumber(ARGV[3])
local previous = redis.call('HMGET', KEYS[1], 'tokens', 'at')
local last = tonumber(previous[2]) or now
local at = math.max(now, last)
local tokens = math.min(capacity, (tonumber(previous[1]) or capacity) + (at - last) * rate)
if tokens < 1 then
  return { 0, (at - now) + math.ceil((1 - tokens) / rate) }
end
redis.call('HSET', KEYS[1], 'tokens', tostring(tokens - 1), 'at', at)
redis.call('PEXPIRE', KEYS[1], (at - now) + math.ceil(capacity / rate))
return { 1, 0 }
`;
const consumeSha = createHash("sha1").update(consumeScript).digest("hex");
const slug = /^[a-z0-9][a-z0-9-]{0,62}$/;
const maxRefillMs = 30 * 24 * 60 * 60 * 1000;

function bucketSpec(bucket, name) {
  for (const prop of ["capacity", "refill", "windowMs"]) {
    positiveInteger(bucket?.[prop], `${name}.${prop}`);
    if (bucket[prop] > 1_000_000_000) throw new RangeError(`${name}.${prop} is too large`);
  }
  if (bucket.capacity * bucket.windowMs / bucket.refill > maxRefillMs) {
    throw new RangeError(`${name} must refill to capacity within 30 days`);
  }
  return { capacity: bucket.capacity, refill: bucket.refill, windowMs: bucket.windowMs };
}

const validReply = reply => Array.isArray(reply) && reply.length === 2 &&
  ((reply[0] === 1 && reply[1] === 0) || (reply[0] === 0 && Number.isSafeInteger(reply[1]) && reply[1] > 0));

// Request admission pipeline, cheapest rejection first:
// load shedder -> local deny cache -> bulkhead full? -> per-instance route bucket
// -> per-principal Redis bucket (breaker + local fallback) -> bulkhead slot -> handler.
export function createRequestAdmission({
  redis, namespace, routes, loadShedder, redisBreaker = {}, clock = () => performance.now(), deniedCacheSize = 10_000,
}) {
  if (typeof redis?.withCommandOptions !== "function") throw new TypeError("A node-redis client is required");
  if (typeof namespace !== "string" || !slug.test(namespace)) throw new TypeError("Invalid limiter namespace");
  positiveInteger(deniedCacheSize, "deniedCacheSize");
  // Every Redis error counts: unlike a provider, Redis never returns a meaningful business error here.
  const breaker = createCircuitBreaker({
    name: "rate-limiter", minimumCalls: 20, consecutiveFailureThreshold: 5, openMs: 1_000, maxOpenMs: 30_000,
    classify: () => "failure", clock, ...redisBreaker,
  });
  const configured = new Map(Object.entries(routes).map(([route, spec]) => {
    if (!slug.test(route)) throw new TypeError(`Invalid route name: ${route}`);
    positiveInteger(spec.timeoutMs, `${route}.timeoutMs`);
    positiveInteger(spec.limiterTimeoutMs, `${route}.limiterTimeoutMs`);
    if (spec.limiterTimeoutMs >= spec.timeoutMs) throw new RangeError(`${route}: limiter budget must be shorter than request budget`);
    const priority = spec.priority ?? "normal";
    assertPriority(priority);
    const whenLimiterDown = spec.whenLimiterDown ?? "local";
    if (!["local", "reject"].includes(whenLimiterDown)) throw new TypeError(`${route}.whenLimiterDown must be local or reject`);
    const perPrincipal = bucketSpec(spec.perPrincipal, `${route}.perPrincipal`);
    return [route, {
      priority, whenLimiterDown, timeoutMs: spec.timeoutMs, limiterTimeoutMs: spec.limiterTimeoutMs,
      redisArguments: [perPrincipal.capacity, perPrincipal.refill, perPrincipal.windowMs].map(String),
      instance: createTokenBucket({ ...bucketSpec(spec.perInstance, `${route}.perInstance`), clock }),
      fallback: createKeyedTokenBuckets({ ...perPrincipal, clock, maxKeys: spec.fallbackMaxKeys ?? 10_000 }),
      bulkhead: createBulkhead({ maxConcurrent: spec.maxConcurrent, maxQueue: spec.maxQueue ?? 0, queueTimeoutMs: spec.queueTimeoutMs }),
    }];
  }));
  if (!configured.size) throw new TypeError("Configure at least one route");
  const denied = new Map();

  const rateLimited = ms => new ServiceError(429, "RATE_LIMITED", "The request quota was exceeded", { retryAfterSeconds: retryAfterSeconds(ms) });
  const overloaded = (ms = 1000) => new ServiceError(503, "OVERLOADED", "The service is busy, please retry", { retryAfterSeconds: retryAfterSeconds(ms) });

  function rememberDenial(key, ms) {
    denied.delete(key);
    if (denied.size >= deniedCacheSize) denied.delete(denied.keys().next().value);
    denied.set(key, clock() + ms);
  }

  async function evaluate(key, args, signal) {
    const client = redis.withCommandOptions({ abortSignal: signal });
    try {
      return await client.evalSha(consumeSha, { keys: [key], arguments: args });
    } catch (error) {
      if (!String(error?.message).startsWith("NOSCRIPT")) throw error;
      return client.eval(consumeScript, { keys: [key], arguments: args });
    }
  }

  async function principalDecision(policy, key, requestSignal) {
    try {
      return await breaker.execute(() => withDeadline(async signal => {
        const reply = await evaluate(key, policy.redisArguments, signal);
        if (!validReply(reply)) throw new ServiceError(503, "PROVIDER_UNAVAILABLE", "Invalid rate-limiter reply");
        return { allowed: reply[0] === 1, retryAfterMs: reply[1] };
      }, policy.limiterTimeoutMs, {
        signal: requestSignal,
        timeoutError: new ServiceError(504, "PROVIDER_TIMEOUT", "Rate limiter timed out"),
      }), { signal: requestSignal });
    } catch (cause) {
      if (requestSignal.aborted) throw requestSignal.reason;
      // Degraded mode: per-instance approximation instead of failing every request while Redis is down.
      if (policy.whenLimiterDown === "local") return policy.fallback.take(key);
      throw new ServiceError(503, "LIMITER_UNAVAILABLE", "The request could not be admitted", { retryAfterSeconds: 1, cause });
    }
  }

  async function admit(route, principal, operation, { signal } = {}) {
    const policy = configured.get(route);
    if (!policy) throw new TypeError(`Unknown admission route: ${route}`);
    if (typeof principal !== "string" || !principal.trim() || principal.length > 512) {
      throw new TypeError("A verified principal is required");
    }
    signal?.throwIfAborted();
    if (loadShedder?.shouldShed(policy.priority)) throw overloaded();
    const key = `${namespace}:${route}:{${createHash("sha256").update(principal).digest("hex")}}`;
    const deniedUntil = denied.get(key);
    if (deniedUntil !== undefined) {
      const remaining = deniedUntil - clock();
      if (remaining > 0) throw rateLimited(remaining);
      denied.delete(key);
    }
    if (policy.bulkhead.isFull()) {
      throw new ServiceError(503, "CAPACITY_EXHAUSTED", "Service is at capacity", { retryAfterSeconds: 1 });
    }
    return withDeadline(async requestSignal => {
      const local = policy.instance.take();
      if (!local.allowed) throw overloaded(local.retryAfterMs);
      const decision = await principalDecision(policy, key, requestSignal);
      if (!decision.allowed) {
        rememberDenial(key, decision.retryAfterMs);
        throw rateLimited(decision.retryAfterMs);
      }
      return policy.bulkhead.run(() => operation(requestSignal), { signal: requestSignal });
    }, policy.timeoutMs, { signal });
  }

  return Object.freeze({
    admit,
    health: () => ({
      limiter: breaker.state(),
      routes: Object.fromEntries([...configured].map(([route, policy]) => [route, policy.bulkhead.stats()])),
    }),
  });
}
