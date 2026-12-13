import { describe, expect, it } from "bun:test";

import { USAGE } from "./init";
import { parseInitArgs } from "./initArgs";

describe("parseInitArgs", () => {
  it("prompts, installs and leaves the engine open by default", () => {
    expect(parseInitArgs([])).toEqual({ yes: false, install: true, up: false });
  });

  it("runs the project after the install with --up, which --no-install would skip", () => {
    expect(parseInitArgs(["--up"]).up).toBe(true);
    expect(() => parseInitArgs(["--up", "--no-install"])).toThrow(
      "--up runs the project, which needs the install: drop --no-install",
    );
  });

  it("takes every default with --yes or -y", () => {
    expect(parseInitArgs(["--yes"]).yes).toBe(true);
    expect(parseInitArgs(["-y"]).yes).toBe(true);
  });

  it("preselects the engine with --database or -d", () => {
    expect(parseInitArgs(["--database", "mysql"]).database).toBe("mysql");
    expect(parseInitArgs(["-d", "mssql"]).database).toBe("mssql");
    expect(parseInitArgs(["--database=pg"]).database).toBe("pg");
    expect(parseInitArgs(["--database", "sqlite"]).database).toBe("sqlite");
  });

  it("preselects the example with --example", () => {
    expect(parseInitArgs(["--example", "books"]).example).toBe("books");
    expect(parseInitArgs(["--example=books"]).example).toBe("books");
    expect(parseInitArgs([])).not.toHaveProperty("example");
  });

  it("takes --example helpdesk, and names both on an unknown one", () => {
    expect(parseInitArgs(["--example", "helpdesk"]).example).toBe("helpdesk");
    expect(() => parseInitArgs(["--example", "nope"])).toThrow(
      "--example must be one of books, helpdesk",
    );
    expect(USAGE).not.toContain("[--example books]");
  });

  it("answers the database name question with --db-name", () => {
    expect(parseInitArgs(["--db-name", "shop"]).dbName).toBe("shop");
    expect(parseInitArgs(["--db-name=shop"]).dbName).toBe("shop");
    expect(parseInitArgs([])).not.toHaveProperty("dbName");
  });

  it("answers the database port question with --db-port", () => {
    expect(parseInitArgs(["--db-port", "15432"]).dbPort).toBe(15432);
    expect(parseInitArgs(["--db-port=15432"]).dbPort).toBe(15432);
    expect(parseInitArgs([])).not.toHaveProperty("dbPort");
  });

  it("skips the install with --no-install", () => {
    expect(parseInitArgs(["--no-install"]).install).toBe(false);
  });

  it("answers the frontend question with --frontend or --no-frontend", () => {
    expect(parseInitArgs(["--frontend"]).frontend).toBe(true);
    expect(parseInitArgs(["--no-frontend"]).frontend).toBe(false);
    expect(parseInitArgs([])).not.toHaveProperty("frontend");
  });

  it("answers the REST question with --rest or --no-rest", () => {
    expect(parseInitArgs(["--rest"]).rest).toBe(true);
    expect(parseInitArgs(["--no-rest"]).rest).toBe(false);
    expect(parseInitArgs([])).not.toHaveProperty("rest");
  });

  it("answers the tRPC question with --trpc or --no-trpc", () => {
    expect(parseInitArgs(["--trpc"]).trpc).toBe(true);
    expect(parseInitArgs(["--no-trpc"]).trpc).toBe(false);
    expect(parseInitArgs([])).not.toHaveProperty("trpc");
  });

  it("answers the RabbitMQ and AI questions with --rabbitmq/--no-rabbitmq and --ai/--no-ai", () => {
    expect(parseInitArgs(["--rabbitmq"]).rabbitmq).toBe(true);
    expect(parseInitArgs(["--no-rabbitmq"]).rabbitmq).toBe(false);
    expect(parseInitArgs(["--ai"]).ai).toBe(true);
    expect(parseInitArgs(["--no-ai"]).ai).toBe(false);
    expect(parseInitArgs([])).not.toHaveProperty("rabbitmq");
    expect(parseInitArgs([])).not.toHaveProperty("ai");
  });

  it("answers the MCP question with --mcp or --no-mcp", () => {
    expect(parseInitArgs(["--mcp"]).mcp).toBe(true);
    expect(parseInitArgs(["--no-mcp"]).mcp).toBe(false);
    expect(parseInitArgs([])).not.toHaveProperty("mcp");
  });

  it("answers the auth question with --auth or --no-auth", () => {
    expect(parseInitArgs(["--auth"]).auth).toBe(true);
    expect(parseInitArgs(["--no-auth"]).auth).toBe(false);
    expect(parseInitArgs([])).not.toHaveProperty("auth");
  });

  it("answers the Redis question with --redis or --no-redis", () => {
    expect(parseInitArgs(["--redis"]).redis).toBe(true);
    expect(parseInitArgs(["--no-redis"]).redis).toBe(false);
    expect(parseInitArgs([])).not.toHaveProperty("redis");
  });

  it("answers the data-tools question with --data-tools or --no-data-tools", () => {
    expect(parseInitArgs(["--data-tools"]).dataTools).toBe(true);
    expect(parseInitArgs(["--no-data-tools"]).dataTools).toBe(false);
    expect(parseInitArgs([])).not.toHaveProperty("dataTools");
  });

  it("answers the cron question with --cron or --no-cron", () => {
    expect(parseInitArgs(["--cron"]).cron).toBe(true);
    expect(parseInitArgs(["--no-cron"]).cron).toBe(false);
    expect(parseInitArgs([])).not.toHaveProperty("cron");
  });

  it("answers the rate-limit question with --rate-limit or --no-rate-limit", () => {
    expect(parseInitArgs(["--rate-limit"]).rateLimit).toBe(true);
    expect(parseInitArgs(["--no-rate-limit"]).rateLimit).toBe(false);
    expect(parseInitArgs([])).not.toHaveProperty("rateLimit");
  });

  it("answers the metrics question with --metrics or --no-metrics", () => {
    expect(parseInitArgs(["--metrics"]).metrics).toBe(true);
    expect(parseInitArgs(["--no-metrics"]).metrics).toBe(false);
    expect(parseInitArgs([])).not.toHaveProperty("metrics");
  });

  it("answers the tracing question with --tracing or --no-tracing", () => {
    expect(parseInitArgs(["--tracing"]).tracing).toBe(true);
    expect(parseInitArgs(["--no-tracing"]).tracing).toBe(false);
    expect(parseInitArgs([])).not.toHaveProperty("tracing");
  });

  it("answers the computed-column question with --virtual-columns or --no-virtual-columns", () => {
    expect(parseInitArgs(["--virtual-columns"]).virtualColumns).toBe(true);
    expect(parseInitArgs(["--no-virtual-columns"]).virtualColumns).toBe(false);
    expect(parseInitArgs([])).not.toHaveProperty("virtualColumns");
  });

  it("rejects an unknown engine", () => {
    expect(() => parseInitArgs(["--database", "oracle"])).toThrow(
      "--database must be one of pg, mysql, mssql, sqlite",
    );
  });

  it("rejects a database name SQL would not accept", () => {
    expect(() => parseInitArgs(["--db-name", "My-DB"])).toThrow(
      "--db-name: Use lowercase letters, digits and _, not starting with a digit, up to 63 characters.",
    );
  });

  it("rejects a database port out of range or not a number", () => {
    expect(() => parseInitArgs(["--db-port", "70000"])).toThrow(
      "--db-port: Use a port number from 1 to 65535.",
    );
    expect(() => parseInitArgs(["--db-port", "54x"])).toThrow(
      "--db-port: Use a port number from 1 to 65535.",
    );
  });

  it("rejects an unknown flag", () => {
    expect(() => parseInitArgs(["--force"])).toThrow();
  });

  it("rejects a positional argument", () => {
    expect(() => parseInitArgs(["my-api"])).toThrow();
  });
});
