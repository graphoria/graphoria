import { monitorEventLoopDelay } from "node:perf_hooks";

import { isMetricsEnabled, onScrape, setGauge } from "./metrics";

const noop = () => {};

export const startRuntimeMetrics = (): (() => void) => {
  if (!isMetricsEnabled()) return noop;
  const monitor = monitorEventLoopDelay({ resolution: 10 });
  monitor.enable();
  const stopCollecting = onScrape(() => {
    setGauge("graphoria_event_loop_lag_p99_seconds", {}, monitor.percentile(99) / 1e9);
    setGauge("graphoria_event_loop_lag_max_seconds", {}, monitor.max / 1e9);
    setGauge("graphoria_process_resident_memory_bytes", {}, process.memoryUsage.rss());
    monitor.reset();
  });
  return () => {
    stopCollecting();
    monitor.disable();
  };
};
