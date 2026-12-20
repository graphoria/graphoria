import { createHistogram } from "node:perf_hooks";

import { isMetricsEnabled, onScrape, setGauge } from "./metrics";

const noop = () => {};

const RESOLUTION_MS = 10;

export const startRuntimeMetrics = (): (() => void) => {
  if (!isMetricsEnabled()) return noop;
  // Not monitorEventLoopDelay: from Bun 1.5.0 it records the time between samples, resolution
  // included, and forgets the last sample on reset(), so a block that starts at a scrape is lost.
  const lag = createHistogram();
  let last = performance.now();
  const sampler = setInterval(() => {
    const now = performance.now();
    lag.record(Math.max(1, Math.round((now - last - RESOLUTION_MS) * 1e6)));
    last = now;
  }, RESOLUTION_MS);
  sampler.unref();
  const stopCollecting = onScrape(() => {
    setGauge("graphoria_event_loop_lag_p99_seconds", {}, lag.percentile(99) / 1e9);
    setGauge("graphoria_event_loop_lag_max_seconds", {}, lag.max / 1e9);
    setGauge("graphoria_process_resident_memory_bytes", {}, process.memoryUsage.rss());
    lag.reset();
  });
  return () => {
    stopCollecting();
    clearInterval(sampler);
  };
};
