import { ServiceError, positiveInteger, ratio, retryAfterSeconds } from "./errors.mjs";

const localRejections = new Set(["CAPACITY_EXHAUSTED", "QUEUE_TIMEOUT", "PROVIDER_QUEUE_TIMEOUT", "PROVIDER_THROTTLED"]);

// Default outcome classification. Local capacity rejections say nothing about the dependency's health.
// A permanent error (for example an invalid recipient) proves the dependency answered, so it counts as healthy.
export function classifyDependencyError(error) {
  if (localRejections.has(error?.code)) return "ignore";
  if (error?.permanent === true) return "success";
  return "failure";
}

// Circuit breaker with a time-bucketed rolling window. It opens on a high failure rate, a high
// slow-call rate, or a run of consecutive failures (for low traffic). Open time grows exponentially
// on repeated failed recoveries. Outcomes from calls started before a state change are ignored.
export function createCircuitBreaker({
  name = "dependency",
  windowMs = 10_000,
  bucketCount = 10,
  minimumCalls = 10,
  failureRateThreshold = 0.5,
  consecutiveFailureThreshold = 5,
  slowCallMs,
  slowCallRateThreshold = 1,
  openMs = 5_000,
  maxOpenMs = 60_000,
  halfOpenMaxCalls = 1,
  classify = classifyDependencyError,
  clock = () => performance.now(),
  onStateChange = () => {},
} = {}) {
  for (const [value, label] of [[windowMs, "windowMs"], [bucketCount, "bucketCount"], [minimumCalls, "minimumCalls"],
    [consecutiveFailureThreshold, "consecutiveFailureThreshold"], [openMs, "openMs"], [maxOpenMs, "maxOpenMs"],
    [halfOpenMaxCalls, "halfOpenMaxCalls"]]) positiveInteger(value, label);
  ratio(failureRateThreshold, "failureRateThreshold");
  ratio(slowCallRateThreshold, "slowCallRateThreshold");
  if (slowCallMs !== undefined) positiveInteger(slowCallMs, "slowCallMs");
  if (maxOpenMs < openMs) throw new RangeError("maxOpenMs must be at least openMs");

  const bucketMs = windowMs / bucketCount;
  const buckets = Array.from({ length: bucketCount }, () => ({ index: -Infinity, calls: 0, failures: 0, slow: 0 }));
  let state = "closed";
  let generation = 0;
  let consecutiveFailures = 0;
  let consecutiveOpens = 0;
  let probeAfter = 0;
  let probesInFlight = 0;
  let probeSuccesses = 0;

  function resetWindow() {
    for (const bucket of buckets) Object.assign(bucket, { index: -Infinity, calls: 0, failures: 0, slow: 0 });
    consecutiveFailures = 0;
  }

  function transition(next) {
    const previous = state;
    state = next;
    generation++;
    probesInFlight = 0;
    probeSuccesses = 0;
    if (previous !== next) onStateChange({ name, from: previous, to: next });
  }

  function trip(now) {
    consecutiveOpens++;
    probeAfter = now + Math.min(maxOpenMs, openMs * 2 ** (consecutiveOpens - 1));
    resetWindow();
    transition("open");
  }

  function record(now, failed, durationMs) {
    const index = Math.floor(now / bucketMs);
    const bucket = buckets[index % bucketCount];
    if (bucket.index !== index) Object.assign(bucket, { index, calls: 0, failures: 0, slow: 0 });
    bucket.calls++;
    if (failed) bucket.failures++;
    if (slowCallMs !== undefined && durationMs >= slowCallMs) bucket.slow++;
    consecutiveFailures = failed ? consecutiveFailures + 1 : 0;
    if (consecutiveFailures >= consecutiveFailureThreshold) return trip(now);
    let calls = 0;
    let failures = 0;
    let slow = 0;
    for (const entry of buckets) {
      if (index - entry.index < bucketCount) {
        calls += entry.calls;
        failures += entry.failures;
        slow += entry.slow;
      }
    }
    if (calls >= minimumCalls &&
        (failures / calls >= failureRateThreshold || (slowCallMs !== undefined && slow / calls >= slowCallRateThreshold))) {
      trip(now);
    }
  }

  function permit(now) {
    if (state === "open") {
      if (now < probeAfter) return null;
      transition("half-open");
    }
    if (state === "half-open") {
      if (probesInFlight >= halfOpenMaxCalls) return null;
      probesInFlight++;
      return { probe: true, generation };
    }
    return { probe: false, generation };
  }

  function settle(ticket, outcome, durationMs) {
    if (ticket.generation !== generation) return;
    const now = clock();
    if (ticket.probe) {
      probesInFlight--;
      if (outcome === "failure") return trip(now);
      if (outcome === "success" && ++probeSuccesses >= halfOpenMaxCalls) {
        consecutiveOpens = 0;
        resetWindow();
        transition("closed");
      }
      return;
    }
    if (outcome !== "ignore") record(now, outcome === "failure", durationMs);
  }

  async function execute(operation, { signal } = {}) {
    signal?.throwIfAborted();
    const started = clock();
    const ticket = permit(started);
    if (!ticket) {
      throw new ServiceError(503, "CIRCUIT_OPEN", `${name} is temporarily unavailable`, {
        retryAfterSeconds: retryAfterSeconds(probeAfter - started), notSent: true,
      });
    }
    try {
      const result = await operation();
      settle(ticket, "success", clock() - started);
      return result;
    } catch (error) {
      // A caller that gave up tells us nothing about the dependency.
      const outcome = signal?.aborted && error === signal.reason ? "ignore" : classify(error);
      settle(ticket, outcome, clock() - started);
      throw error;
    }
  }

  return Object.freeze({
    execute,
    state: () => ({ name, state, consecutiveOpens, retryAt: state === "open" ? probeAfter : null }),
  });
}
