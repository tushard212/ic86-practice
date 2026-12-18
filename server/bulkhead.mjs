import { ServiceError, nonNegativeInteger, positiveInteger } from "./errors.mjs";

// Bulkhead: caps concurrent work and keeps a short, bounded FIFO queue to absorb bursts.
// A slot is held until the operation settles, even if its caller has already timed out.
export function createBulkhead({ maxConcurrent, maxQueue = 0, queueTimeoutMs } = {}) {
  positiveInteger(maxConcurrent, "maxConcurrent");
  nonNegativeInteger(maxQueue, "maxQueue");
  if (maxQueue > 0) positiveInteger(queueTimeoutMs, "queueTimeoutMs");
  let active = 0;
  const queue = [];

  const full = () => active >= maxConcurrent && queue.length >= maxQueue;

  function release() {
    const next = queue.shift();
    // Hand the slot straight to the next waiter so a newcomer cannot jump the queue.
    if (next) next.grant();
    else active--;
  }

  function acquire(signal) {
    signal?.throwIfAborted();
    if (active < maxConcurrent) {
      active++;
      return Promise.resolve();
    }
    if (queue.length >= maxQueue) {
      return Promise.reject(new ServiceError(503, "CAPACITY_EXHAUSTED", "Service is at capacity", { retryAfterSeconds: 1, notSent: true }));
    }
    return new Promise((resolve, reject) => {
      const waiter = {};
      const leave = () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        const index = queue.indexOf(waiter);
        if (index >= 0) queue.splice(index, 1);
      };
      const onAbort = () => {
        leave();
        reject(signal.reason);
      };
      const timer = setTimeout(() => {
        leave();
        reject(new ServiceError(503, "QUEUE_TIMEOUT", "Timed out waiting for capacity", { retryAfterSeconds: 1, notSent: true }));
      }, queueTimeoutMs);
      waiter.grant = () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        resolve();
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      queue.push(waiter);
    });
  }

  async function run(operation, { signal } = {}) {
    await acquire(signal);
    try {
      signal?.throwIfAborted();
      return await operation();
    } finally {
      release();
    }
  }

  return Object.freeze({
    run,
    isFull: full,
    stats: () => ({ active, queued: queue.length, maxConcurrent, maxQueue }),
  });
}
