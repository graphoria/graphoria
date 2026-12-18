import type { Database } from "../types/configuration";

import { addGauge, isMetricsEnabled, observeMetric, setGauge } from "./metrics";

export type StatementKind = "query" | "procedure" | "check" | "commit" | "rollback";

const noop = () => {};

export const timeStatement = (
  database: string,
  kind: StatementKind,
): ((outcome: "success" | "error") => void) => {
  if (!isMetricsEnabled()) return noop;
  const startedAt = Bun.nanoseconds();
  addGauge("graphoria_db_statements_in_flight", { database }, 1);
  let ended = false;
  return (outcome) => {
    if (ended) return;
    ended = true;
    addGauge("graphoria_db_statements_in_flight", { database }, -1);
    observeMetric(
      "graphoria_db_statement_duration_seconds",
      { database, kind, outcome },
      (Bun.nanoseconds() - startedAt) / 1e9,
    );
  };
};

export const recordPoolSizes = (
  databases: readonly Database[],
  poolSize: (db: Database) => number | undefined,
): void => {
  for (const db of databases) {
    const size = poolSize(db);
    if (size !== undefined)
      setGauge("graphoria_db_pool_max_connections", { database: db.name }, size);
  }
};
