import { runChecks, type HealthCheck } from "./health";
import { isMetricsEnabled, setGauge } from "./metrics";

type DependencyChecksOptions = {
  checks: () => HealthCheck[];
  timeoutMs: number;
  intervalMs: number;
};

export const startDependencyChecks = ({
  checks,
  timeoutMs,
  intervalMs,
}: DependencyChecksOptions): (() => void) => {
  if (!isMetricsEnabled() || intervalMs <= 0) return () => {};

  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const run = async () => {
    try {
      const results = await runChecks(checks(), timeoutMs);
      if (stopped) return;
      for (const { check, ok } of results) {
        setGauge(
          "graphoria_dependency_up",
          { kind: check.kind, name: check.name ?? "" },
          ok ? 1 : 0,
        );
      }
    } catch {
      // checks() threw: leave the gauges as they were and try again next time
    }
    if (stopped) return;
    timer = setTimeout(run, intervalMs);
    timer.unref();
  };

  void run();

  return () => {
    stopped = true;
    clearTimeout(timer);
  };
};
