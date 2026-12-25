import { afterEach, beforeEach, describe, expect, it } from "bun:test";

import { configureMetrics, createRegistry, renderMetrics, setMetricsRegistry } from "./metrics";
import { startRuntimeMetrics } from "./runtimeMetrics";

const valueOf = (text: string, series: string) => {
  const line = text.split("\n").find((candidate) => candidate.startsWith(`${series} `));
  return Number(line?.slice(series.length + 1));
};

describe("startRuntimeMetrics", () => {
  beforeEach(() => {
    setMetricsRegistry(createRegistry());
    configureMetrics({ enabled: true });
  });

  afterEach(() => {
    setMetricsRegistry(null);
    configureMetrics({ enabled: false });
  });

  it("shows a blocked event loop in the next scrape, and an idle one in the scrape after", async () => {
    const stop = startRuntimeMetrics();
    await Bun.sleep(30);
    const until = Date.now() + 250;
    while (Date.now() < until) continue;
    await Bun.sleep(30);

    expect(valueOf(renderMetrics(), "graphoria_event_loop_lag_max_seconds")).toBeGreaterThan(0.2);

    await Bun.sleep(100);
    expect(valueOf(renderMetrics(), "graphoria_event_loop_lag_max_seconds")).toBeLessThan(0.1);
    stop();
  });

  it("shows a block that starts right after a scrape", async () => {
    const stop = startRuntimeMetrics();
    try {
      await Bun.sleep(30);
      renderMetrics();
      const until = Date.now() + 250;
      while (Date.now() < until) continue;
      await Bun.sleep(30);

      expect(valueOf(renderMetrics(), "graphoria_event_loop_lag_max_seconds")).toBeGreaterThan(0.2);
    } finally {
      stop();
    }
  });

  it("reads an idle event loop below the sampling resolution", async () => {
    const stop = startRuntimeMetrics();
    try {
      await Bun.sleep(30);
      renderMetrics();
      // One late tick on a busy machine spoils a window; a lag that counts the 10 ms interval
      // spoils them all.
      const p99s: number[] = [];
      const maxes: number[] = [];
      for (let window = 0; window < 5; window++) {
        await Bun.sleep(100);
        const text = renderMetrics();
        p99s.push(valueOf(text, "graphoria_event_loop_lag_p99_seconds"));
        maxes.push(valueOf(text, "graphoria_event_loop_lag_max_seconds"));
      }

      expect(Math.min(...p99s)).toBeLessThan(0.01);
      expect(Math.min(...maxes)).toBeLessThan(0.01);
    } finally {
      stop();
    }
  });

  it("reports the resident memory", () => {
    const stop = startRuntimeMetrics();

    expect(valueOf(renderMetrics(), "graphoria_process_resident_memory_bytes")).toBeGreaterThan(0);
    stop();
  });

  it("stops reading once stopped", () => {
    const stop = startRuntimeMetrics();
    stop();

    expect(renderMetrics()).not.toContain("graphoria_event_loop_");
  });

  it("starts nothing while metrics are off", () => {
    configureMetrics({ enabled: false });
    const stop = startRuntimeMetrics();
    configureMetrics({ enabled: true });

    expect(renderMetrics()).not.toContain("graphoria_event_loop_");
    stop();
  });
});
