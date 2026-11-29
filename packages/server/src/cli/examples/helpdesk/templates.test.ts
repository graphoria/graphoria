import { describe, expect, it } from "bun:test";

import type { DatabaseType } from "../../../config";

import { DEFAULT_PORTS, PROJECT_FILES, type ProjectValues } from "../core";
import { renderProject } from "./templates";

const DATABASE_TYPES: readonly DatabaseType[] = ["pg", "mysql", "mssql", "sqlite"];

const BASE: ProjectValues = {
  example: "helpdesk",
  database: "pg",
  name: "helpdesk",
  dbName: "app",
  dbPassword: "S3cret.pass",
  dbPort: 15432,
  dbPortGiven: false,
  rabbitmq: false,
  ai: false,
  mcp: false,
  auth: false,
  redis: false,
  dataTools: false,
  frontend: false,
  trpc: false,
  cron: false,
  rateLimit: false,
  metrics: false,
  tracing: false,
  virtualColumns: false,
  ports: DEFAULT_PORTS,
  rabbitmqPassword: "rabbit-pass",
  adminSecret: "admin-secret-value",
  jwtSecret: "jwt-secret-value",
  metricsSecret: "metrics-secret-value",
};

const VERSIONS = { graphoria: "0.6.0", bun: "1.4.2" };

describe("helpdesk renderProject paths", () => {
  it("lists the helpdesk files in PROJECT_FILES", () => {
    const files = renderProject(BASE, VERSIONS);
    expect(Object.keys(files)).toEqual([...PROJECT_FILES]);
  });
});

describe("helpdesk seed", () => {
  it("writes the three tables into every engine's seed", () => {
    for (const database of DATABASE_TYPES) {
      const seed = renderProject({ ...BASE, database }, VERSIONS)["seed.sql"];
      expect(seed).toBeString();
      expect(seed!).toContain("organizations");
      expect(seed!).toContain("tickets");
      expect(seed!).toContain("comments");
    }
  });
});
