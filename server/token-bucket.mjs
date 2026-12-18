import { positiveInteger } from "./errors.mjs";

// Token bucket: allows bursts up to capacity and refills `refill` tokens every `windowMs`.
export function createTokenBucket({ capacity, refill, windowMs, clock = () => performance.now() }) {
  positiveInteger(capacity, "capacity");
  positiveInteger(refill, "refill");
  positiveInteger(windowMs, "windowMs");
  const rate = refill / windowMs;
  let tokens = capacity;
  let last = clock();
  return Object.freeze({
    take() {
      const now = Math.max(clock(), last);
      tokens = Math.min(capacity, tokens + (now - last) * rate);
      last = now;
      if (tokens >= 1) {
        tokens -= 1;
        return { allowed: true, retryAfterMs: 0 };
      }
      return { allowed: false, retryAfterMs: Math.ceil((1 - tokens) / rate) };
    },
  });
}

// Per-key buckets with least-recently-used eviction, so memory stays bounded under many keys.
export function createKeyedTokenBuckets({ maxKeys = 10_000, ...spec }) {
  positiveInteger(maxKeys, "maxKeys");
  createTokenBucket(spec);
  const buckets = new Map();
  return Object.freeze({
    take(key) {
      let bucket = buckets.get(key);
      if (bucket) {
        buckets.delete(key);
      } else {
        bucket = createTokenBucket(spec);
        if (buckets.size >= maxKeys) buckets.delete(buckets.keys().next().value);
      }
      buckets.set(key, bucket);
      return bucket.take();
    },
    size: () => buckets.size,
  });
}
