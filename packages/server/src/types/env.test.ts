import { describe, expect, it } from "bun:test";

import { scopedCredentialRole } from "../authentication/capabilities";
import { EnvZod } from "./env";

describe("EnvZod AUTH_STRATEGY", () => {
  const baseEnv = {
    ADMIN_SECRET: "x",
    JWT_SECRET: "y",
  };

  it("leaves authStrategy undefined when AUTH_STRATEGY is unset", () => {
    const env = EnvZod.parse(baseEnv);
    expect(env.authStrategy).toBeUndefined();
  });

  it("parses jwt", () => {
    const env = EnvZod.parse({ ...baseEnv, AUTH_STRATEGY: "jwt" });
    expect(env.authStrategy).toBe("jwt");
  });

  it("parses paseto_local", () => {
    const env = EnvZod.parse({ ...baseEnv, AUTH_STRATEGY: "paseto_local" });
    expect(env.authStrategy).toBe("paseto_local");
  });

  it("parses paseto_public", () => {
    const env = EnvZod.parse({ ...baseEnv, AUTH_STRATEGY: "paseto_public" });
    expect(env.authStrategy).toBe("paseto_public");
  });

  it("rejects invalid AUTH_STRATEGY values", () => {
    expect(() => EnvZod.parse({ ...baseEnv, AUTH_STRATEGY: "bogus" })).toThrow();
  });
});

describe("EnvZod boolean flags", () => {
  const baseEnv = {
    ADMIN_SECRET: "x",
    JWT_SECRET: "y",
  };

  it('parses the string "false" as false (not Boolean("false") === true)', () => {
    const env = EnvZod.parse({
      ...baseEnv,
      CONSOLE_ENABLED: "false",
      CORS_ENABLED: "false",
      GRAPHQL_ENABLED: "false",
      REST_ENABLED: "false",
      PRINT_SCHEMAS: "false",
      QUERY_ON_RESPONSE: "false",
      AI_ENABLED: "false",
      AI_GRAPHQL_ENABLED: "false",
      AI_REST_ENABLED: "false",
      AI_MCP_ENABLED: "false",
      AI_MCP_REQUIRE_ADMIN_SECRET: "false",
    });

    expect(env.console.enabled).toBe(false);
    expect(env.enableCors).toBe(false);
    expect(env.graphqlEnabled).toBe(false);
    expect(env.restEnabled).toBe(false);
    expect(env.schemas.print).toBe(false);
    expect(env.queryOnResponse).toBe(false);
    expect(env.ai.enabled).toBe(false);
    expect(env.ai.graphqlEnabled).toBe(false);
    expect(env.ai.restEnabled).toBe(false);
    expect(env.ai.mcp.enabled).toBe(false);
    expect(env.ai.mcp.requireAdminSecret).toBe(false);
  });

  it("parses truthy strings as true", () => {
    const env = EnvZod.parse({
      ...baseEnv,
      CONSOLE_ENABLED: "true",
      PRINT_SCHEMAS: "1",
      CORS_ENABLED: "yes",
    });
    expect(env.console.enabled).toBe(true);
    expect(env.schemas.print).toBe(true);
    expect(env.enableCors).toBe(true);
  });

  it("applies defaults when unset", () => {
    const env = EnvZod.parse(baseEnv);
    expect(env.console.enabled).toBe(false);
    expect(env.enableCors).toBe(true);
    expect(env.graphqlEnabled).toBe(true);
    expect(env.restEnabled).toBe(true);
    expect(env.schemas.print).toBe(false);
    expect(env.ai.graphqlEnabled).toBe(true);
    expect(env.ai.enabled).toBeUndefined();
  });

  it("rejects unrecognized boolean strings instead of silently coercing", () => {
    expect(() => EnvZod.parse({ ...baseEnv, CONSOLE_ENABLED: "flase" })).toThrow();
  });
});

describe("EnvZod MAX_QUERY_DEPTH", () => {
  const baseEnv = {
    ADMIN_SECRET: "x",
    JWT_SECRET: "y",
  };

  it("defaults to 8 so the depth limit is on without configuration", () => {
    expect(EnvZod.parse(baseEnv).maxQueryDepth).toBe(8);
  });

  it("keeps 0 as the explicit opt-out for unlimited depth", () => {
    expect(EnvZod.parse({ ...baseEnv, MAX_QUERY_DEPTH: "0" }).maxQueryDepth).toBe(0);
  });

  it("parses an explicit limit", () => {
    expect(EnvZod.parse({ ...baseEnv, MAX_QUERY_DEPTH: "20" }).maxQueryDepth).toBe(20);
  });
});

describe("EnvZod QUERY_TIMEOUT_MS", () => {
  const baseEnv = {
    ADMIN_SECRET: "x",
    JWT_SECRET: "y",
  };

  it("bounds every query by default", () => {
    expect(EnvZod.parse(baseEnv).queryTimeoutMs).toBe(10_000);
  });

  it("coerces the string form", () => {
    expect(EnvZod.parse({ ...baseEnv, QUERY_TIMEOUT_MS: "2500" }).queryTimeoutMs).toBe(2500);
  });

  it("keeps 0 as the explicit opt-out", () => {
    expect(EnvZod.parse({ ...baseEnv, QUERY_TIMEOUT_MS: "0" }).queryTimeoutMs).toBe(0);
  });

  it("rejects a negative timeout", () => {
    expect(() => EnvZod.parse({ ...baseEnv, QUERY_TIMEOUT_MS: "-1" })).toThrow();
  });
});

describe("EnvZod PROCEDURE_TIMEOUT_MS", () => {
  const baseEnv = {
    ADMIN_SECRET: "x",
    JWT_SECRET: "y",
  };

  it("bounds every stored procedure call by default", () => {
    expect(EnvZod.parse(baseEnv).procedureTimeoutMs).toBe(5000);
  });

  it("coerces the string form", () => {
    expect(EnvZod.parse({ ...baseEnv, PROCEDURE_TIMEOUT_MS: "2500" }).procedureTimeoutMs).toBe(
      2500,
    );
  });

  it("keeps 0 as the explicit opt-out", () => {
    expect(EnvZod.parse({ ...baseEnv, PROCEDURE_TIMEOUT_MS: "0" }).procedureTimeoutMs).toBe(0);
  });

  it("rejects a negative timeout", () => {
    expect(() => EnvZod.parse({ ...baseEnv, PROCEDURE_TIMEOUT_MS: "-1" })).toThrow();
  });

  it("rejects a fractional timeout", () => {
    expect(() => EnvZod.parse({ ...baseEnv, PROCEDURE_TIMEOUT_MS: "1.5" })).toThrow();
  });

  it("rejects a timeout longer than a timer can wait", () => {
    expect(
      EnvZod.parse({ ...baseEnv, PROCEDURE_TIMEOUT_MS: "2147483647" }).procedureTimeoutMs,
    ).toBe(2_147_483_647);
    expect(() => EnvZod.parse({ ...baseEnv, PROCEDURE_TIMEOUT_MS: "2147483648" })).toThrow();
  });
});

describe("EnvZod MAX_QUERY_COST", () => {
  const baseEnv = {
    ADMIN_SECRET: "x",
    JWT_SECRET: "y",
  };

  it("ships off, so an operator opts in to the cost budget", () => {
    expect(EnvZod.parse(baseEnv).maxQueryCost).toBe(0);
  });

  it("coerces the string form", () => {
    expect(EnvZod.parse({ ...baseEnv, MAX_QUERY_COST: "100000" }).maxQueryCost).toBe(100_000);
  });

  it("rejects a negative budget", () => {
    expect(() => EnvZod.parse({ ...baseEnv, MAX_QUERY_COST: "-1" })).toThrow();
  });
});

describe("EnvZod RATE_LIMIT_*", () => {
  const baseEnv = {
    ADMIN_SECRET: "x",
    JWT_SECRET: "y",
  };

  it("ships off, for both authenticated and anonymous callers", () => {
    const env = EnvZod.parse(baseEnv);

    expect(env.rateLimit.max).toBe(0);
    expect(env.rateLimit.anonymousMax).toBe(0);
  });

  it("defaults the window to a minute", () => {
    expect(EnvZod.parse(baseEnv).rateLimit.windowMs).toBe(60_000);
  });

  it("coerces the string forms", () => {
    const env = EnvZod.parse({
      ...baseEnv,
      RATE_LIMIT_MAX: "600",
      RATE_LIMIT_ANONYMOUS_MAX: "60",
      RATE_LIMIT_WINDOW_MS: "30000",
    });

    expect(env.rateLimit).toMatchObject({ max: 600, anonymousMax: 60, windowMs: 30_000 });
  });

  it("trusts the socket address unless told otherwise", () => {
    expect(EnvZod.parse(baseEnv).rateLimit.trustProxy).toBe(false);
  });

  it('parses the string "false" for RATE_LIMIT_TRUST_PROXY', () => {
    expect(EnvZod.parse({ ...baseEnv, RATE_LIMIT_TRUST_PROXY: "false" }).rateLimit.trustProxy).toBe(
      false,
    );
    expect(EnvZod.parse({ ...baseEnv, RATE_LIMIT_TRUST_PROXY: "true" }).rateLimit.trustProxy).toBe(
      true,
    );
  });

  it("rejects a negative limit", () => {
    expect(() => EnvZod.parse({ ...baseEnv, RATE_LIMIT_MAX: "-1" })).toThrow();
    expect(() => EnvZod.parse({ ...baseEnv, RATE_LIMIT_ANONYMOUS_MAX: "-1" })).toThrow();
  });

  it("rejects a window of zero", () => {
    expect(() => EnvZod.parse({ ...baseEnv, RATE_LIMIT_WINDOW_MS: "0" })).toThrow();
  });
});

describe("EnvZod secret lists", () => {
  it("parses a single secret as a one-element list", () => {
    const env = EnvZod.parse({ ADMIN_SECRET: "a", JWT_SECRET: "j" });
    expect(env.admin.secrets).toEqual(["a"]);
    expect(env.jwt.secrets).toEqual(["j"]);
  });

  it("splits comma-separated secrets in order, trimming whitespace and dropping blanks", () => {
    const env = EnvZod.parse({
      ADMIN_SECRET: " new , old ,,",
      JWT_SECRET: "j2,j1",
      PASETO_LOCAL_KEY: "k4.local.b, k4.local.a",
      PASETO_PUBLIC_KEY: "k4.public.b,k4.public.a,",
    });
    expect(env.admin.secrets).toEqual(["new", "old"]);
    expect(env.jwt.secrets).toEqual(["j2", "j1"]);
    expect(env.paseto.localKeys).toEqual(["k4.local.b", "k4.local.a"]);
    expect(env.paseto.publicKeys).toEqual(["k4.public.b", "k4.public.a"]);
  });

  it("yields an empty list for an unset or blank secret", () => {
    const env = EnvZod.parse({ ADMIN_SECRET: "a", JWT_SECRET: " , " });
    expect(env.jwt.secrets).toEqual([]);
    expect(env.paseto.localKeys).toEqual([]);
    expect(env.paseto.publicKeys).toEqual([]);
  });

  it("still refuses to parse without ADMIN_SECRET", () => {
    expect(() => EnvZod.parse({ JWT_SECRET: "j" })).toThrow();
  });

  it("keeps PASETO_SECRET_KEY as a single value", () => {
    const env = EnvZod.parse({ ADMIN_SECRET: "a", PASETO_SECRET_KEY: "k4.secret.x" });
    expect(env.paseto.secretKey).toBe("k4.secret.x");
  });
});

describe("EnvZod scoped admin secrets", () => {
  const baseEnv = {
    ADMIN_SECRET: "x",
    JWT_SECRET: "y",
  };

  it("defaults every scoped secret to an empty list", () => {
    const env = EnvZod.parse(baseEnv);
    expect(env.console.readSecrets).toEqual([]);
    expect(env.console.writeSecrets).toEqual([]);
    expect(env.ai.secrets).toEqual([]);
    expect(env.ai.mcp.secrets).toEqual([]);
  });

  it("splits each scoped secret on commas like ADMIN_SECRET", () => {
    const env = EnvZod.parse({
      ...baseEnv,
      CONSOLE_READ_SECRET: "read-new, read-old",
      CONSOLE_WRITE_SECRET: "write-new,write-old,",
      AI_SECRET: "ai-new",
      AI_MCP_SECRET: " mcp-new ,mcp-old",
    });
    expect(env.console.readSecrets).toEqual(["read-new", "read-old"]);
    expect(env.console.writeSecrets).toEqual(["write-new", "write-old"]);
    expect(env.ai.secrets).toEqual(["ai-new"]);
    expect(env.ai.mcp.secrets).toEqual(["mcp-new", "mcp-old"]);
  });
});

describe("EnvZod metrics", () => {
  const baseEnv = {
    ADMIN_SECRET: "x",
    JWT_SECRET: "y",
  };

  it("ships off, on /metrics, with no scoped secret and a 200-name cap", () => {
    const env = EnvZod.parse(baseEnv);

    expect(env.metrics).toEqual({
      enabled: false,
      endpoint: "/metrics",
      secrets: [],
      maxOperationLabels: 200,
      dependencyIntervalMs: 15000,
    });
  });

  it("reads the endpoint, the cap and a rotating secret list", () => {
    const env = EnvZod.parse({
      ...baseEnv,
      METRICS_ENABLED: "true",
      METRICS_ENDPOINT: "/_metrics",
      METRICS_SECRET: "new,old",
      METRICS_MAX_OPERATION_LABELS: "50",
    });

    expect(env.metrics).toEqual({
      enabled: true,
      endpoint: "/_metrics",
      secrets: ["new", "old"],
      maxOperationLabels: 50,
      dependencyIntervalMs: 15000,
    });
  });

  it("reads the dependency interval, accepts 0 and refuses a negative or fractional one", () => {
    expect(
      EnvZod.parse({ ...baseEnv, METRICS_DEPENDENCY_INTERVAL_MS: "0" }).metrics
        .dependencyIntervalMs,
    ).toBe(0);
    expect(() => EnvZod.parse({ ...baseEnv, METRICS_DEPENDENCY_INTERVAL_MS: "-1" })).toThrow();
    expect(() => EnvZod.parse({ ...baseEnv, METRICS_DEPENDENCY_INTERVAL_MS: "1.5" })).toThrow();
  });

  it("accepts the longest timer delay as the dependency interval and refuses one past it", () => {
    expect(
      EnvZod.parse({ ...baseEnv, METRICS_DEPENDENCY_INTERVAL_MS: "2147483647" }).metrics
        .dependencyIntervalMs,
    ).toBe(2_147_483_647);
    expect(() =>
      EnvZod.parse({ ...baseEnv, METRICS_DEPENDENCY_INTERVAL_MS: "2147483648" }),
    ).toThrow();
  });

  it("rejects a cap below one", () => {
    expect(() => EnvZod.parse({ ...baseEnv, METRICS_MAX_OPERATION_LABELS: "0" })).toThrow();
  });
});

describe("EnvZod tRPC", () => {
  const baseEnv = {
    ADMIN_SECRET: "x",
    JWT_SECRET: "y",
  };

  it("ships off, on /trpc, with batches capped at 10 calls", () => {
    const env = EnvZod.parse(baseEnv);

    expect(env.trpc).toEqual({ enabled: false, endpoint: "/trpc", maxBatchSize: 10 });
  });

  it("reads the gate, the endpoint and a coerced batch size", () => {
    const env = EnvZod.parse({
      ...baseEnv,
      TRPC_ENABLED: "true",
      TRPC_ENDPOINT: "/rpc",
      TRPC_MAX_BATCH_SIZE: "25",
    });

    expect(env.trpc).toEqual({ enabled: true, endpoint: "/rpc", maxBatchSize: 25 });
  });

  it("keeps TRPC_ENABLED=false off rather than coercing it on", () => {
    const env = EnvZod.parse({ ...baseEnv, TRPC_ENABLED: "false" });

    expect(env.trpc.enabled).toBe(false);
  });

  it("rejects a batch size of zero", () => {
    expect(() => EnvZod.parse({ ...baseEnv, TRPC_MAX_BATCH_SIZE: "0" })).toThrow();
  });
});

describe("EnvZod tracing", () => {
  const baseEnv = {
    ADMIN_SECRET: "x",
    JWT_SECRET: "y",
  };

  it("ships off, pointed at a local collector, sampling everything", () => {
    const env = EnvZod.parse(baseEnv);

    expect(env.tracing).toEqual({
      enabled: false,
      endpoint: "http://localhost:4318",
      headers: "",
      serviceName: "graphoria",
      sampleRatio: 1,
      keepErrors: true,
      keepSlowMs: 0,
    });
  });

  it("reads the gate and the standard OTEL variables around it", () => {
    const env = EnvZod.parse({
      ...baseEnv,
      TRACING_ENABLED: "true",
      OTEL_EXPORTER_OTLP_ENDPOINT: "https://collector.internal:4318",
      OTEL_EXPORTER_OTLP_HEADERS: "api-key=abc",
      OTEL_SERVICE_NAME: "graphoria-eu",
      OTEL_TRACES_SAMPLER_ARG: "0.25",
      OTEL_RESOURCE_ATTRIBUTES: "k8s.pod.name=api-1",
    });

    expect(env.tracing).toEqual({
      enabled: true,
      endpoint: "https://collector.internal:4318",
      headers: "api-key=abc",
      serviceName: "graphoria-eu",
      sampleRatio: 0.25,
      keepErrors: true,
      keepSlowMs: 0,
      resourceAttributes: "k8s.pod.name=api-1",
    });
  });

  it("keeps TRACING_ENABLED=false off rather than coercing it on", () => {
    expect(EnvZod.parse({ ...baseEnv, TRACING_ENABLED: "false" }).tracing.enabled).toBe(false);
  });

  it.each(["-0.1", "1.5"])("rejects a sampler ratio outside 0..1 (%s)", (ratio) => {
    expect(() => EnvZod.parse({ ...baseEnv, OTEL_TRACES_SAMPLER_ARG: ratio })).toThrow();
  });

  it("keeps TRACING_KEEP_ERRORS=false off rather than coercing it on", () => {
    expect(EnvZod.parse({ ...baseEnv, TRACING_KEEP_ERRORS: "false" }).tracing.keepErrors).toBe(
      false,
    );
  });

  it("reads TRACING_KEEP_SLOW_MS as milliseconds", () => {
    expect(EnvZod.parse({ ...baseEnv, TRACING_KEEP_SLOW_MS: "1000" }).tracing.keepSlowMs).toBe(
      1000,
    );
  });

  it.each(["-1", "1.5"])("rejects a TRACING_KEEP_SLOW_MS that is not a whole count (%s)", (ms) => {
    expect(() => EnvZod.parse({ ...baseEnv, TRACING_KEEP_SLOW_MS: ms })).toThrow();
  });
});

describe("EnvZod SHUTDOWN_*", () => {
  const baseEnv = {
    ADMIN_SECRET: "x",
    JWT_SECRET: "y",
  };

  it("handles signals and drains for 8 seconds by default", () => {
    expect(EnvZod.parse(baseEnv).shutdown).toEqual({ timeoutMs: 8000, handleSignals: true });
  });

  it("parses the string forms", () => {
    const env = EnvZod.parse({
      ...baseEnv,
      SHUTDOWN_TIMEOUT_MS: "0",
      SHUTDOWN_HANDLE_SIGNALS: "false",
    });
    expect(env.shutdown).toEqual({ timeoutMs: 0, handleSignals: false });
  });

  it("rejects a negative timeout", () => {
    expect(() => EnvZod.parse({ ...baseEnv, SHUTDOWN_TIMEOUT_MS: "-1" })).toThrow();
  });
});

describe("EnvZod DB_CONNECT_RETRY_MS", () => {
  const baseEnv = {
    ADMIN_SECRET: "x",
    JWT_SECRET: "y",
  };

  it("defaults to 60000", () => {
    expect(EnvZod.parse(baseEnv).dbConnectRetryMs).toBe(60000);
  });

  it("reads 0 as a single attempt", () => {
    expect(EnvZod.parse({ ...baseEnv, DB_CONNECT_RETRY_MS: "0" }).dbConnectRetryMs).toBe(0);
  });

  it("coerces a number of milliseconds", () => {
    expect(EnvZod.parse({ ...baseEnv, DB_CONNECT_RETRY_MS: "2500" }).dbConnectRetryMs).toBe(2500);
  });

  it("rejects a negative window", () => {
    expect(() => EnvZod.parse({ ...baseEnv, DB_CONNECT_RETRY_MS: "-1" })).toThrow();
  });
});

describe("EnvZod AI_SECRET_ROLE / AI_MCP_SECRET_ROLE", () => {
  const baseEnv = {
    ADMIN_SECRET: "x",
    JWT_SECRET: "y",
  };

  it("reads the agent credential as the superadmin role and the MCP one as anonymous", () => {
    const env = EnvZod.parse(baseEnv);
    expect(scopedCredentialRole(env, "ai")).toBe("superadmin");
    expect(scopedCredentialRole(env, "mcp")).toBe("anonymous");
  });

  it("follows SUPERADMIN_ROLE and ANONYMOUS_ROLE when they are renamed", () => {
    const env = EnvZod.parse({ ...baseEnv, SUPERADMIN_ROLE: "root", ANONYMOUS_ROLE: "guest" });
    expect(scopedCredentialRole(env, "ai")).toBe("root");
    expect(scopedCredentialRole(env, "mcp")).toBe("guest");
  });

  // createHandlers and createGraphQLEngine lay their options over the parsed env.
  it("reads the agent credential as a superadmin role set after the parse", () => {
    const env = { ...EnvZod.parse(baseEnv), superadmin: { role: "root" } };
    expect(scopedCredentialRole(env, "ai")).toBe("root");
  });

  it("reads the MCP credential as an anonymous role set after the parse", () => {
    const env = { ...EnvZod.parse(baseEnv), anonymousRole: "guest" };
    expect(scopedCredentialRole(env, "mcp")).toBe("guest");
  });

  it("takes the roles it is given", () => {
    const env = EnvZod.parse({
      ...baseEnv,
      AI_SECRET_ROLE: "analyst",
      AI_MCP_SECRET_ROLE: "reporter",
    });
    expect(env.ai.secretRole).toBe("analyst");
    expect(env.ai.mcp.secretRole).toBe("reporter");
  });
});

describe("EnvZod AI_TIMEOUT_MS", () => {
  const baseEnv = {
    ADMIN_SECRET: "x",
    JWT_SECRET: "y",
  };

  it("bounds every LLM call by default", () => {
    expect(EnvZod.parse(baseEnv).ai.timeoutMs).toBe(60000);
  });

  it("keeps 0 as the explicit opt-out", () => {
    expect(EnvZod.parse({ ...baseEnv, AI_TIMEOUT_MS: "0" }).ai.timeoutMs).toBe(0);
  });

  it("rejects a negative timeout", () => {
    expect(() => EnvZod.parse({ ...baseEnv, AI_TIMEOUT_MS: "-1" })).toThrow();
  });
});

describe("EnvZod AUTH_STORE", () => {
  const baseEnv = { ADMIN_SECRET: "x", JWT_SECRET: "y" };

  it("leaves authStore undefined when AUTH_STORE is unset", () => {
    expect(EnvZod.parse(baseEnv).authStore).toBeUndefined();
  });

  it("reads AUTH_STORE", () => {
    expect(EnvZod.parse({ ...baseEnv, AUTH_STORE: "tokens" }).authStore).toBe("tokens");
  });
});

describe("EnvZod stores", () => {
  const baseEnv = { ADMIN_SECRET: "x", JWT_SECRET: "y" };

  it("counts rate limits in this process by default", () => {
    expect(EnvZod.parse(baseEnv).rateLimit.store).toBe("memory");
  });

  it("reads RATE_LIMIT_STORE", () => {
    expect(EnvZod.parse({ ...baseEnv, RATE_LIMIT_STORE: "shared" }).rateLimit.store).toBe("shared");
  });

  it("flags a leftover CACHE_STORE and reads no Redis URL", () => {
    const env = EnvZod.parse({ ...baseEnv, CACHE_STORE: "redis", REDIS_URL: "redis://x:6379" });

    expect(env.leftoverCacheStore).toBe(true);
    expect(env).not.toHaveProperty("cache");
    expect(EnvZod.parse(baseEnv).leftoverCacheStore).toBe(false);
  });
});

describe("EnvZod OUTPUT_DIR and SCHEMAS_OUTPUT_DIR", () => {
  const baseEnv = { ADMIN_SECRET: "x", JWT_SECRET: "y" };
  const dirs = (input: Record<string, string>) => {
    const env = EnvZod.parse({ ...baseEnv, ...input });
    return [env.outputDir, env.schemas.outputDir, env.leftoverSchemasOutputDir];
  };

  it("roots the generated files at ./.graphoria by default", () => {
    expect(dirs({})).toEqual(["./.graphoria", "./.graphoria/schemas", undefined]);
  });

  it("puts the schemas under OUTPUT_DIR", () => {
    expect(dirs({ OUTPUT_DIR: "./out" })).toEqual(["./out", "out/schemas", undefined]);
  });

  it("still writes a lone SCHEMAS_OUTPUT_DIR's path, flagged as read", () => {
    expect(dirs({ SCHEMAS_OUTPUT_DIR: "./legacy" })).toEqual(["./.graphoria", "./legacy", "read"]);
  });

  it("ignores SCHEMAS_OUTPUT_DIR once OUTPUT_DIR is set, flagged as ignored", () => {
    expect(dirs({ OUTPUT_DIR: "./out", SCHEMAS_OUTPUT_DIR: "./legacy" })).toEqual([
      "./out",
      "out/schemas",
      "ignored",
    ]);
  });
});
