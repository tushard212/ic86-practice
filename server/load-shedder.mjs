import { monitorEventLoopDelay } from "node:perf_hooks";
import { positiveInteger } from "./errors.mjs";

const rank = Object.freeze({ low: 1, normal: 2, critical: 3 });

export function assertPriority(priority) {
  if (!Object.hasOwn(rank, priority)) throw new TypeError(`Unknown priority: ${priority}`);
}

// Adaptive load shedding. When event-loop p99 delay passes maxDelayMs, low-priority work is refused;
// past twice that, normal work too. Critical work (quiz saves, Submit, payment webhooks) is never shed
// here; its own bulkhead bounds it instead.
export function createLoadShedder({ maxDelayMs = 100, sampleMs = 500, measure } = {}) {
  positiveInteger(maxDelayMs, "maxDelayMs");
  positiveInteger(sampleMs, "sampleMs");
  let histogram;
  if (!measure) {
    histogram = monitorEventLoopDelay({ resolution: 10 });
    histogram.enable();
    measure = () => {
      const delayMs = histogram.percentile(99) / 1e6;
      histogram.reset();
      return delayMs;
    };
  }
  let level = 0;
  const sample = () => {
    const delayMs = measure();
    level = delayMs >= maxDelayMs * 2 ? 2 : delayMs >= maxDelayMs ? 1 : 0;
    return level;
  };
  const timer = setInterval(sample, sampleMs);
  timer.unref();
  return Object.freeze({
    shouldShed(priority) {
      assertPriority(priority);
      return rank[priority] <= level;
    },
    level: () => level,
    sample,
    stop() {
      clearInterval(timer);
      histogram?.disable();
    },
  });
}
