import { afterEach, beforeEach, describe, expect, it } from "bun:test";

import type { Database } from "../types/configuration";

import { databaseAdapters } from "../databases/core/function-mapping";
import { recordPoolSizes, timeStatement } from "./dbMetrics";
import { configureMetrics, createRegistry, setMetricsRegistry } from "./metrics";

describe("database metrics", () => {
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

  it("holds a statement in flight until it is ended, and times it", () => {
    const end = timeStatement("main", "query");
    expect(registry.render()).toContain('graphoria_db_statements_in_flight{database="main"} 1');

    end("success");
    expect(registry.render()).toContain('graphoria_db_statements_in_flight{database="main"} 0');
    expect(registry.render()).toContain(
      'graphoria_db_statement_duration_seconds_count{database="main",kind="query",outcome="success"} 1',
    );
  });

  it("ends a statement once, however often it is ended", () => {
    const end = timeStatement("main", "commit");
    end("error");
    end("error");

    expect(registry.render()).toContain('graphoria_db_statements_in_flight{database="main"} 0');
    expect(registry.render()).toContain(
      'graphoria_db_statement_duration_seconds_count{database="main",kind="commit",outcome="error"} 1',
    );
  });

  it("records nothing while metrics are off", () => {
    configureMetrics({ enabled: false });
    timeStatement("main", "query")("success");

    expect(registry.render()).not.toContain("graphoria_db_");
  });

  it("reports the pool size of each engine that has a pool", () => {
    const databases = [
      { name: "a", type: "pg", connectionOptions: { max: 7 } },
      { name: "b", type: "mysql", connectionOptions: { max: 12 } },
      { name: "c", type: "mssql", connectionOptions: { pool: { max: 4 } } },
      { name: "d", type: "sqlite" },
    ].map((db) => ({ connection: {}, ...db }) as unknown as Database);

    recordPoolSizes(databases, (db) => databaseAdapters[db.type].poolSize(db));

    const text = registry.render();
    expect(text).toContain('graphoria_db_pool_max_connections{database="a"} 7');
    expect(text).toContain('graphoria_db_pool_max_connections{database="b"} 12');
    expect(text).toContain('graphoria_db_pool_max_connections{database="c"} 4');
    expect(text).not.toContain('database="d"');
  });
});
