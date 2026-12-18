import { ServiceError, positiveInteger } from "./errors.mjs";

// Runs operation(signal) with a hard deadline. The signal is aborted when the deadline expires
// or the parent signal aborts; the returned promise settles even if the operation ignores it.
export async function withDeadline(operation, timeoutMs, {
  signal: parent,
  timeoutError = new ServiceError(504, "REQUEST_TIMEOUT", "The request deadline expired"),
} = {}) {
  positiveInteger(timeoutMs, "timeoutMs");
  if (timeoutMs > 2_147_483_647) throw new RangeError("timeoutMs exceeds the timer range");
  parent?.throwIfAborted();
  const controller = new AbortController();
  const signal = parent ? AbortSignal.any([parent, controller.signal]) : controller.signal;
  let onAbort;
  const deadline = new Promise((_, reject) => {
    onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
  });
  const timer = setTimeout(() => controller.abort(timeoutError), timeoutMs);
  try {
    return await Promise.race([
      deadline,
      Promise.resolve().then(() => {
        signal.throwIfAborted();
        return operation(signal);
      }),
    ]);
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", onAbort);
  }
}

export function abortableSleep(milliseconds, signal) {
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, milliseconds);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}
