import { abortableSleep } from "./deadline.mjs";
import { positiveInteger, ratio } from "./errors.mjs";

const transient = new Set([
  "PROVIDER_UNAVAILABLE", "PROVIDER_TIMEOUT", "PROVIDER_THROTTLED", "PROVIDER_QUEUE_TIMEOUT",
  "CAPACITY_EXHAUSTED", "QUEUE_TIMEOUT", "CIRCUIT_OPEN", "LIMITER_UNAVAILABLE",
  "ECONNRESET", "ECONNREFUSED", "ETIMEDOUT", "EPIPE", "EAI_AGAIN",
]);

export const isTransient = error => error?.permanent !== true && transient.has(error?.code);

// Retry budget: every first attempt deposits `ratio` tokens and every retry spends one, so retries
// stay a small fraction of traffic during an outage instead of multiplying load (retry storm).
export function createRetryBudget({ ratio: depositRatio = 0.1, minPerSecond = 1, maxTokens = 100, clock = () => performance.now() } = {}) {
  ratio(depositRatio, "ratio");
  positiveInteger(minPerSecond, "minPerSecond");
  positiveInteger(maxTokens, "maxTokens");
  let tokens = maxTokens;
  let last = clock();
  const refill = () => {
    const now = Math.max(clock(), last);
    tokens = Math.min(maxTokens, tokens + (now - last) / 1000 * minPerSecond);
    last = now;
  };
  return Object.freeze({
    recordRequest() {
      refill();
      tokens = Math.min(maxTokens, tokens + depositRatio);
    },
    tryAcquire() {
      refill();
      if (tokens < 1) return false;
      tokens -= 1;
      return true;
    },
  });
}

// Retries transient failures with capped exponential backoff and full jitter. Use only for idempotent
// operations or ones protected by an idempotency key: a timeout does not prove the first try failed.
export async function retry(operation, {
  maxAttempts = 3, baseDelayMs = 100, maxDelayMs = 2_000, isRetryable = isTransient,
  budget, signal, random = Math.random, sleep = abortableSleep,
} = {}) {
  positiveInteger(maxAttempts, "maxAttempts");
  positiveInteger(baseDelayMs, "baseDelayMs");
  positiveInteger(maxDelayMs, "maxDelayMs");
  budget?.recordRequest();
  for (let attempt = 1; ; attempt++) {
    signal?.throwIfAborted();
    try {
      return await operation({ attempt, signal });
    } catch (error) {
      if (attempt >= maxAttempts || signal?.aborted || !isRetryable(error)) throw error;
      const hintedMs = (error.retryAfterSeconds ?? 0) * 1000;
      // Waiting longer than our own cap would hold the caller hostage; surface the error instead.
      if (hintedMs > maxDelayMs) throw error;
      if (budget && !budget.tryAcquire()) throw error;
      const backoffMs = random() * Math.min(maxDelayMs, baseDelayMs * 2 ** (attempt - 1));
      await sleep(Math.max(hintedMs, backoffMs), signal);
    }
  }
}
