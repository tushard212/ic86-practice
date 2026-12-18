import { createBulkhead } from "./bulkhead.mjs";
import { createCircuitBreaker } from "./circuit-breaker.mjs";
import { withDeadline } from "./deadline.mjs";
import { ServiceError, positiveInteger, retryAfterSeconds } from "./errors.mjs";
import { createTokenBucket } from "./token-bucket.mjs";

// Decorator for any outbound dependency (payment, identity, email, SMS):
// provider quota -> circuit breaker -> deadline -> bulkhead slot -> operation.
export function createResilientCall({
  name, timeoutMs, maxConcurrent, maxQueue = 0, queueTimeoutMs, rate, breaker = {}, clock = () => performance.now(),
}) {
  if (typeof name !== "string" || !name.trim()) throw new TypeError("A dependency name is required");
  positiveInteger(timeoutMs, `${name}.timeoutMs`);
  const circuit = createCircuitBreaker({ name, clock, ...breaker });
  const bulkhead = createBulkhead({ maxConcurrent, maxQueue, queueTimeoutMs });
  const quota = rate ? createTokenBucket({ ...rate, clock }) : null;

  async function call(operation, { signal } = {}) {
    signal?.throwIfAborted();
    const decision = quota?.take();
    if (decision && !decision.allowed) {
      throw new ServiceError(503, "PROVIDER_THROTTLED", `${name} quota is exhausted`, {
        retryAfterSeconds: retryAfterSeconds(decision.retryAfterMs), notSent: true,
      });
    }
    return circuit.execute(async () => {
      const timeoutError = new ServiceError(504, "PROVIDER_TIMEOUT", `${name} did not respond in time`);
      let started = false;
      try {
        return await withDeadline(requestSignal => bulkhead.run(() => {
          started = true;
          return operation(requestSignal);
        }, { signal: requestSignal }), timeoutMs, { signal, timeoutError });
      } catch (error) {
        // Timing out while still queued means the request never left this process.
        if (error === timeoutError && !started) {
          throw new ServiceError(503, "PROVIDER_QUEUE_TIMEOUT", `${name} had no free slot before the deadline`, {
            retryAfterSeconds: 1, notSent: true, cause: error,
          });
        }
        throw error;
      }
    }, { signal });
  }

  return Object.freeze({ call, health: () => ({ ...circuit.state(), ...bulkhead.stats() }) });
}
