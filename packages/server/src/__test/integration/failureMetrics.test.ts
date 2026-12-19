import { afterAll, beforeAll, describe, expect, it } from "bun:test";

import type { StartedServer } from "./harness";

import { CONNECTIONS, fieldName, MYSQL_CONNECTION_OPTIONS } from "./config";
import { integrationEnabled, startServer } from "./harness";
import { createTcpProxy } from "./tcpProxy";

const SCRAPE_SECRET = "scrape-me";

const metricsEnv = {
  metrics: {
    enabled: true,
    endpoint: "/metrics",
    secrets: [SCRAPE_SECRET],
    maxOperationLabels: 200,
    dependencyIntervalMs: 0,
  },
};

/** `"<class> <count>"` for each class `operation` failed with, as the admin. */
const classesIn = async ({ context }: StartedServer, operation: string) => {
  const response = await Bun.fetch(`http://localhost:${context.server.port}/metrics`, {
    headers: { "x-admin-secret": SCRAPE_SECRET },
  });
  const series = new RegExp(
    `^graphoria_operation_errors_total\\{class="(\\w+)",operation="${operation}",role="superadmin"\\} (\\d+)$`,
    "gm",
  );
  return [...(await response.text()).matchAll(series)].map(
    ([, errorClass, count]) => `${errorClass} ${count}`,
  );
};

const RENAME = {
  pg: ["ALTER TABLE app.tags RENAME TO tags_gone", "ALTER TABLE app.tags_gone RENAME TO tags"],
  mysql: [
    "RENAME TABLE graphoria_app.tags TO graphoria_app.tags_gone",
    "RENAME TABLE graphoria_app.tags_gone TO graphoria_app.tags",
  ],
  mssql: ["EXEC sp_rename 'app.tags', 'tags_gone'", "EXEC sp_rename 'app.tags_gone', 'tags'"],
  sqlite: ["ALTER TABLE tags RENAME TO tags_gone", "ALTER TABLE tags_gone RENAME TO tags"],
} as const;

/** The class of a failed statement is read from the driver's own error, so each driver is asked. */
describe.skipIf(!integrationEnabled).each(["pg", "mysql", "mssql", "sqlite"] as const)(
  "failed statements in /metrics: %s",
  (engine) => {
    let started: StartedServer;

    const ask = (document: string) => started.context.gqlRaw(document, {}, { admin: true });

    beforeAll(async () => {
      started = await startServer({ engine, env: metricsEnv });
    });

    afterAll(async () => {
      await started?.stop();
    });

    // MySQL and SQLite take such a value without an error: there is nothing to count.
    it.skipIf(engine === "mysql" || engine === "sqlite")(
      "counts a value the database cannot convert as the client's",
      async () => {
        const projects = fieldName(engine, "app", "projects");
        await ask(
          `query BadDate { ${projects}(where: { launched_on: { eq: "not-a-date" } }) { id } }`,
        );

        expect(await classesIn(started, "BadDate")).toEqual(["client 1"]);
      },
    );

    it("counts what a document itself gets wrong as the client's, never the database's", async () => {
      const projects = fieldName(engine, "app", "projects");
      for (const selection of [
        "{ budget @uppercase }",
        "{ budget @divide(by: 0) }",
        "{ name @truncate(length: -1) }",
        "{ name @pad(length: 2000000000) }",
        "(offset: -1) { id }",
      ]) {
        await ask(`query Mistake { ${projects}${selection} }`);
      }

      // Each engine refuses some of the five and answers the others.
      expect((await classesIn(started, "Mistake")).map((series) => series.split(" ")[0])).toEqual([
        "client",
      ]);
    });

    it("counts a missing table as the database's", async () => {
      const [gone, back] = RENAME[engine];
      await started.context.sql(gone);
      try {
        await ask(`query Gone { ${fieldName(engine, "app", "tags")} { id } }`);
      } finally {
        await started.context.sql(back);
      }

      expect(await classesIn(started, "Gone")).toEqual(["database 1"]);
    });
  },
);

describe.skipIf(!integrationEnabled).each(["pg", "mysql", "mssql"] as const)(
  "a database that goes away: %s",
  (engine) => {
    it("counts every query that fails, though they may share one error", async () => {
      const proxy = await createTcpProxy(CONNECTIONS[engine]);
      const started = await startServer({
        engine,
        env: metricsEnv,
        config: {
          databases: [
            engine === "mysql"
              ? {
                  name: "default",
                  enabled: true,
                  type: engine,
                  connection: { ...CONNECTIONS.mysql, host: "127.0.0.1", port: proxy.port },
                  connectionOptions: MYSQL_CONNECTION_OPTIONS,
                }
              : {
                  name: "default",
                  enabled: true,
                  type: engine,
                  connection: { ...CONNECTIONS[engine], host: "127.0.0.1", port: proxy.port },
                },
          ],
        },
      });
      const ask = () =>
        started.context.gqlRaw(
          `query Away { ${fieldName(engine, "app", "projects")} { id } }`,
          {},
          { admin: true },
        );

      try {
        expect((await ask()).status).toBe(200);
        await proxy.down();

        const answers = await Promise.all([ask(), ask(), ask()]);

        expect(answers.map(({ status }) => status)).toEqual([400, 400, 400]);
        expect(await classesIn(started, "Away")).toEqual(["database 3"]);
      } finally {
        await proxy.up();
        await started.stop();
        await proxy.close();
      }
    });
  },
);
