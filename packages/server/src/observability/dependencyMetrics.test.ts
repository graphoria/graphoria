import { afterEach, beforeEach, describe, expect, it } from "bun:test";

import { startDependencyChecks } from "./dependencyMetrics";
import { configureMetrics, createRegistry, setMetricsRegistry } from "./metrics";

const until = async (predicate: () => boolean, ms = 1_000) => {
  const deadline = Date.now() + ms;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("condition not met in time");
    await Bun.sleep(5);
  }
};

describe("startDependencyChecks", () => {
  let registry: ReturnType<typeof createRegistry>;

  beforeEach(() => {
    registry = createRegistry();
    setMetricsRegistry(registry);
    configureMetrics({ enabled: true });
  });

  afterEach(() => {
    setMetricsRegistry(null);
    configureMetrics({ enabled: false });
  });

  it("sets 1 for a check that passes, and 0 for one that answers false or throws", async () => {
    const stop = startDependencyChecks({
      timeoutMs: 50,
      intervalMs: 1_000,
      checks: () => [
        { kind: "database", name: "main", probe: () => true },
        { kind: "redis", name: "cache", probe: () => false },
        {
          kind: "rabbitmq",
          name: "bus",
          probe: async () => {
            throw new Error("down");
          },
        },
      ],
    });
    await until(() => registry.render().includes('kind="rabbitmq"'));

    expect(registry.render()).toContain('graphoria_dependency_up{kind="database",name="main"} 1');
    expect(registry.render()).toContain('graphoria_dependency_up{kind="redis",name="cache"} 0');
    expect(registry.render()).toContain('graphoria_dependency_up{kind="rabbitmq",name="bus"} 0');
    stop();
  });

  it("reads 0 for a check that never answers, once the timeout passes", async () => {
    const stop = startDependencyChecks({
      timeoutMs: 30,
      intervalMs: 1_000,
      checks: () => [
        { kind: "database", name: "main", probe: () => new Promise<boolean>(() => {}) },
      ],
    });
    await Bun.sleep(60);

    expect(registry.render()).toContain('graphoria_dependency_up{kind="database",name="main"} 0');
    stop();
  });

  it("starts a run only once the previous one settled", async () => {
    let runs = 0;
    const stop = startDependencyChecks({
      timeoutMs: 100,
      intervalMs: 10,
      checks: () => [
        {
          kind: "database",
          name: "main",
          probe: () => {
            runs++;
            return new Promise<boolean>(() => {});
          },
        },
      ],
    });

    await Bun.sleep(60);
    expect(runs).toBe(1);
    await Bun.sleep(100);
    expect(runs).toBe(2);
    stop();
  });

  it("reads the checks again on every run", async () => {
    let runs = 0;
    const stop = startDependencyChecks({
      timeoutMs: 50,
      intervalMs: 10,
      checks: () => {
        runs++;
        return runs === 1
          ? [{ kind: "database", name: "main", probe: () => true }]
          : [
              { kind: "database", name: "main", probe: () => true },
              { kind: "rabbitmq", name: "bus", probe: () => true },
            ];
      },
    });
    await until(() => registry.render().includes('kind="rabbitmq"'));

    expect(registry.render()).toContain('graphoria_dependency_up{kind="database",name="main"} 1');
    expect(registry.render()).toContain('graphoria_dependency_up{kind="rabbitmq",name="bus"} 1');
    stop();
  });

  it("runs nothing more once stopped, and nothing while metrics are off", async () => {
    let runs = 0;
    const checks = () => {
      runs++;
      return [{ kind: "database", name: "main", probe: () => true }];
    };

    startDependencyChecks({ timeoutMs: 50, intervalMs: 10, checks })();
    await Bun.sleep(35);
    expect(runs).toBe(1);

    configureMetrics({ enabled: false });
    runs = 0;
    const stop = startDependencyChecks({ timeoutMs: 50, intervalMs: 10, checks });
    await Bun.sleep(35);
    expect(runs).toBe(0);
    stop();
  });

  it("runs nothing with an interval of 0", async () => {
    let calls = 0;
    const stop = startDependencyChecks({
      timeoutMs: 50,
      intervalMs: 0,
      checks: () => [
        {
          kind: "database",
          name: "main",
          probe: () => {
            calls++;
            return true;
          },
        },
      ],
    });
    await Bun.sleep(50);

    expect(calls).toBe(0);
    expect(registry.render()).not.toContain("graphoria_dependency_up");
    stop();
  });
});
