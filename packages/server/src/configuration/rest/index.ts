import { match } from "path-to-regexp";
import z from "zod";

import type { MatchFunction } from "path-to-regexp";
import type { AnalysisResult } from "../../analyzeQuery/types";
import type { SchemaEntities } from "../../configuration/getSchemas";
import type { Auth, Operations } from "../../types/configuration";
import type { HandleGraphQLRequest } from "../gql/handleGraphQLRequestFactory";

import { analyzeQuery } from "../../analyzeQuery";
import { isMetricsEnabled, reserveOperationLabel } from "../../observability/metrics";
import { countingHandlerErrors, timingHandler } from "../../observability/operationErrors";
import { isTracingEnabled, traced, type SpanOptions } from "../../observability/tracing";
import { buildCacheStore, registerCache } from "../../singletons/cache";

export type AuthOperation = "login" | "logout" | "refresh" | "me";

const AUTH_ROUTE_KEYS: readonly AuthOperation[] = ["login", "logout", "refresh", "me"];

export type OperationsEnhanced = {
  [K in keyof Operations]: Operations[K] & {
    queryStructure: AnalysisResult | null;
    /** Only on an operation with a REST route */
    testPath?: MatchFunction<Partial<Record<string, string | string[]>>>;
    hasError: boolean;
    routeKey: K;
    authOperation?: AuthOperation;
  };
};

// `traced` hands back a function over `never` arguments. The wrapper takes the
// same arguments and answers a promise of the same value, which is sound
// because every slot it fills accepts `T | Promise<T>` and is awaited.
const spanned = <F extends (...args: never[]) => unknown>(
  name: string,
  options: SpanOptions,
  run: F,
): F => traced(name, options, run) as unknown as F;

// The operation's own code, counted while metrics are on and spanned while
// tracing is on, on whichever surface runs it.
const recordedCode = (
  { handler, hooks, type }: Operations[string],
  labels: { operation: string; role: string },
) => {
  const counting = isMetricsEnabled();
  const tracing = isTracingEnabled();
  if (counting) reserveOperationLabel(labels.operation);
  const attributes = { "graphoria.operation": labels.operation, "graphoria.role": labels.role };
  const hook = <TArgs extends unknown[], TResult>(
    name: string,
    run: (...args: TArgs) => TResult | Promise<TResult>,
  ) => {
    const counted = counting ? countingHandlerErrors(run, labels) : run;
    return tracing
      ? spanned(`hook ${name}`, { attributes: { "graphoria.hook": name, ...attributes } }, counted)
      : counted;
  };
  const timed =
    handler &&
    (counting
      ? timingHandler(countingHandlerErrors(handler, labels), { ...labels, type })
      : handler);

  return {
    ...(handler && {
      handler:
        tracing && timed
          ? spanned(
              `${type} ${labels.operation}`,
              { attributes: { ...attributes, "graphoria.operation.type": type } },
              timed,
            )
          : timed,
    }),
    ...(hooks && {
      hooks: {
        // A hook this list misses still runs, uncounted.
        ...hooks,
        ...(hooks.init && { init: hook("init", hooks.init) }),
        ...(hooks.beforeRequest && { beforeRequest: hook("beforeRequest", hooks.beforeRequest) }),
        ...(hooks.afterRequest && { afterRequest: hook("afterRequest", hooks.afterRequest) }),
      },
    }),
  };
};

export const buildApiRoutes = (
  entities: SchemaEntities,
  gql: HandleGraphQLRequest,
  auth: Auth | null = null,
  gqlSuperadminHandler: HandleGraphQLRequest | null = null,
  role = "",
) => {
  const operationsEnhanced: OperationsEnhanced = {};

  for (const [routeKey, routeConfig] of Object.entries(entities.operations)) {
    // Skip validation for custom handler endpoints (they don't have a query)
    let queryStructure: AnalysisResult | null = null;
    let hasError = false;

    if (routeConfig.query) {
      // Operation queries come from the configuration, not from a caller, so the
      // depth and cost limits do not apply to them — they would turn an
      // operator's own deep or wide query into a dead route — and their
      // `"$session.<path>"` literals are the caller's claims.
      const validationErrors = gql.hasErrors(routeConfig.query, {
        enforceDepthLimit: false,
        enforceCostLimit: false,
        operator: true,
        countRejection: false,
      });

      if (validationErrors.hasErrors) {
        // Without a superadmin handler this is the superadmin role's own pass: a
        // query its schema cannot validate validates for no role.
        const superadminErrors = gqlSuperadminHandler
          ? gqlSuperadminHandler.hasErrors(routeConfig.query, {
              enforceDepthLimit: false,
              enforceCostLimit: false,
              operator: true,
              countRejection: false,
            })
          : validationErrors;

        if (superadminErrors.hasErrors) {
          throw new Error(
            `Endpoint ${routeKey} has invalid query: ${superadminErrors.validationErrors
              .map((error) => error.message)
              .join("; ")}`,
          );
        }
      }

      hasError = validationErrors.hasErrors;

      queryStructure = analyzeQuery(routeConfig.query, entities);

      // Once, on the superadmin role's own pass: it has every operation, and a
      // field is of the same kind in every role that has it.
      if (!gqlSuperadminHandler) {
        try {
          gql.assertProcedureBlock(queryStructure);
        } catch (error) {
          throw new Error(`Endpoint ${routeKey} has invalid query: ${(error as Error).message}`);
        }
      }
    }

    if (routeConfig.cache) {
      registerCache(routeKey, buildCacheStore(routeKey, routeConfig.cache));
    }

    operationsEnhanced[routeKey] = {
      ...routeConfig,
      ...((isMetricsEnabled() || isTracingEnabled()) &&
        recordedCode(routeConfig, { operation: routeKey, role })),
      queryStructure,
      ...(routeConfig.rest && { testPath: match(routeConfig.rest.path) }),
      hasError,
      routeKey,
    };
  }

  if (auth?.enabled) {
    // The auth routes below take these keys: an operation under one of them would
    // silently lose its route to them.
    const taken = AUTH_ROUTE_KEYS.find((key) => Object.hasOwn(operationsEnhanced, key));
    if (taken) {
      throw new Error(
        `Operation "${taken}" uses a key reserved for the auth routes while auth is enabled (${AUTH_ROUTE_KEYS.join(", ")}): rename it`,
      );
    }

    operationsEnhanced["login"] = {
      type: "mutation",
      hasError: false,
      routeKey: "login",
      testPath: match("/auth/login"),
      queryStructure: null,
      authOperation: "login",
      description: "Authentication check endpoint",
      rest: {
        path: "/auth/login",
        method: "POST",
        body: z.object({
          username: z.string().min(1),
          password: z.string().min(1),
        }),
      },
      output: z.object({
        access_token: z.string(),
        expires_in: z.number(),
        role: z.string(),
      }),
    };

    operationsEnhanced["logout"] = {
      type: "mutation",
      hasError: false,
      routeKey: "logout",
      testPath: match("/auth/logout"),
      queryStructure: null,
      authOperation: "logout",
      description: "Logout endpoint",
      rest: { path: "/auth/logout", method: "POST" },
      output: z.boolean(),
    };

    operationsEnhanced["refresh"] = {
      type: "mutation",
      hasError: false,
      routeKey: "refresh",
      testPath: match("/auth/refresh"),
      queryStructure: null,
      authOperation: "refresh",
      description: "Refresh endpoint",
      rest: { path: "/auth/refresh", method: "POST" },
      output: z.object({
        access_token: z.string(),
        expires_in: z.number(),
        role: z.string(),
      }),
    };

    operationsEnhanced["me"] = {
      type: "query",
      hasError: false,
      routeKey: "me",
      testPath: match("/auth/me"),
      queryStructure: null,
      authOperation: "me",
      description: "Me endpoint",
      rest: { path: "/auth/me", method: "GET" },
      output: z.object({
        username: z.string(),
        role: z.string(),
      }),
    };

    // The REST factory keeps the first route on a method and path, and operations
    // come first: one on an auth route's would answer in its place.
    const authRoutes = AUTH_ROUTE_KEYS.map((key) => operationsEnhanced[key]!);
    for (const route of Object.values(operationsEnhanced)) {
      const shadowed = authRoutes.find(
        (authRoute) =>
          !route.authOperation &&
          route.rest !== undefined &&
          authRoute.rest!.method === route.rest.method &&
          authRoute.rest!.path === route.rest.path,
      );
      if (shadowed) {
        throw new Error(
          `Operation "${route.routeKey}" uses the auth route ${shadowed.rest!.method} ${shadowed.rest!.path} while auth is enabled: change its path`,
        );
      }
    }
  }

  return {
    operationsEnhanced,
  };
};
