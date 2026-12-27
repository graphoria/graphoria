import { isString } from "es-toolkit";
import {
  execute,
  getArgumentValues,
  getNamedType,
  getVariableValues,
  Kind,
  KnownDirectivesRule,
  MaxIntrospectionDepthRule,
  OverlappingFieldsCanBeMergedRule,
  parse,
  specifiedRules,
  validate,
  ValuesOfCorrectTypeRule,
} from "graphql";
import { LRUCache } from "lru-cache";

import type { BunRequest } from "bun";
import type { DocumentNode, GraphQLError, GraphQLObjectType, VariableValues } from "graphql";
import type { RoleEntities } from "../../ai/adapter";
import type {
  AnalysisResult,
  OperationAnalysis,
  SelectionAnalysis,
} from "../../analyzeQuery/types";
import type { SchemaEntities } from "../../configuration/getSchemas";
import type { ProcedureUnit } from "../../databases";
import { recordValueReads } from "../../databases/common";
import type { OperationHandlerOptions } from "../../config/types/operation";
import type { Auth } from "../../types/configuration";
import type { SessionContext } from "../../utils/sessionVariables";
import type { OperationsEnhanced } from "../rest";
import type { ProcedureErrorCode } from "../../databases/core/procedureErrors";
import type { QuerySource } from "../../logging/slowQuery";
import type { CallerContext } from "../rest/handleRESTRequestFactory";

import { analyzeQuery } from "../../analyzeQuery";
import { assertArgumentValues } from "../../analyzeQuery/argumentLimit";
import { scoreQueryCost } from "../../analyzeQuery/costLimit";
import { depthLimitRule, isDepthLimitError } from "../../analyzeQuery/depthLimit";
import { CONTROL_FLOW_DIRECTIVES } from "../../analyzeQuery/directiveUtils";
import { introspectionLimitRule } from "../../analyzeQuery/introspectionLimit";
import { reservedVariableNamesRule } from "../../analyzeQuery/reservedVariables";
import {
  fixedOperationFields,
  resolveOperationSelections,
  selectOperation,
} from "../../analyzeQuery/resolveSelections";
import { resolveVariables } from "../../analyzeQuery/resolveVariables";
import {
  operatorValuesRule,
  sessionClaimPositionsRule,
  sessionLiteralOf,
} from "../../analyzeQuery/sessionClaims";
import { transformDirectivesRule } from "../../analyzeQuery/transformDirectives";
import { assertVariableFields } from "../../analyzeQuery/variableFields";
import {
  callStoredProcedure,
  commitStoredProcedures,
  createProcedureUnit,
  executeQueryJSON,
  generateSQL,
  rollbackStoredProcedures,
} from "../../databases";
import { proxyRemoteField } from "../../remoteSchemas/proxy";
import { getAgent } from "../../singletons/ai";
import { actorFromSession, audit } from "../../logging/audit";
import { env } from "../../singletons/env";
import { queueManager } from "../../singletons/queues";
import { EntitySource } from "../../types/resolver";
import { filterResultBySelection } from "../../utils/selection";
import { handleAuthMeQuery, handleAuthMutation } from "./gqlAuthOperations";
import { findProcedureBlock } from "./procedureBlock";
import { logger } from "../../logging";
import { recordDocument } from "../../observability/documentMetrics";
import {
  incMetric,
  isMetricsEnabled,
  observeMetric,
  reserveOperationLabel,
} from "../../observability/metrics";
import {
  countingErrors,
  markOperationError,
  recordProcedureFailure,
} from "../../observability/operationErrors";
import { startSpan, withActiveSpan } from "../../observability/tracing";

/**
 * What an operation field runs with: the routes and options the role's REST
 * factory prepares. Typed here rather than as a `Pick` of that factory's
 * return type, which would make the two factories' inferred types circular.
 */
export type OperationRoutes = {
  operationsEnhanced: OperationsEnhanced;
  operationRuntime: {
    handlerOptions: (caller: CallerContext) => OperationHandlerOptions;
    initDataOf: (route: OperationsEnhanced[string]) => Promise<unknown>;
  };
};

export type FieldError = {
  message: string;
  path: string[];
  extensions: { code: ProcedureErrorCode; innerPath?: (string | number)[] };
};

// Handle GraphQL query
export const handleGraphQLRequestFactory = (
  entities: SchemaEntities,
  auth: Auth | null = null,
  operations?: () => OperationRoutes,
  schemaRole = "anonymous",
) => {
  const keyOf = (field: SelectionAnalysis) => field.alias || field.name;

  // A stored procedure field that runs in its mutation's transaction.
  const isUnitField = (field: SelectionAnalysis) =>
    field.source === EntitySource.STORED_PROCEDURE &&
    entities.mutationsMap[field.name]?.transactional === true;

  // Mutation handlers by source type
  const mutationHandlers: Partial<
    Record<
      EntitySource,
      (
        field: SelectionAnalysis,
        variableValues: VariableValues,
        queryAnalysis: AnalysisResult,
        req: BunRequest | undefined,
        session: SessionContext | undefined,
        callerValues: Record<string, unknown>,
        unit?: ProcedureUnit,
      ) => Promise<{ data: object; errors?: FieldError[] }>
    >
  > = {
    [EntitySource.QUEUE_PUBLISHER]: async (
      field,
      variableValues,
      _queryAnalysis,
      _req,
      session,
    ) => {
      const publisher = entities.queuesMap[field.name];

      if (!publisher) {
        throw new Error(`Queue publisher not found: ${field.name}`);
      }

      const { data } = argumentsOf(field, entities.schema.getMutationType(), variableValues);

      audit().emit({
        action: "queue.publish",
        actor: actorFromSession(session),
        target: { kind: "publisher", name: publisher.resolverName },
      });

      return {
        data: {
          [field.alias || field.name]: await queueManager?.sendMessage(
            publisher.resolverName,
            data?.toString() ?? "",
          ),
        },
      };
    },

    [EntitySource.AUTH]: (field, variableValues, _queryAnalysis, req, session) =>
      handleAuthMutation(
        field,
        argumentsOf(field, entities.schema.getMutationType(), variableValues),
        auth,
        req,
        session,
      ),

    [EntitySource.OPERATION]: async (field, variableValues, _queryAnalysis, req, session) => {
      const entry = entities.getResolverEntry(field.name);
      const routes = operations?.();
      const route =
        entry?.source === EntitySource.OPERATION
          ? routes?.operationsEnhanced[entry.key]
          : undefined;

      if (!routes || !route) {
        throw new Error(`Operation not found: ${field.name}`);
      }

      // First, as on REST: a caller who cannot run the operation learns nothing from its input.
      if (route.hasError) {
        throw new Error("You are not authorized");
      }

      let input: unknown =
        argumentsOf(field, entities.schema.getMutationType(), variableValues).input ?? {};

      // As on tRPC: defaults applied, refinements enforced.
      if (route.input) {
        const parsed = await route.input.safeParseAsync(input);
        if (!parsed.success) {
          const issues = parsed.error.issues.map(
            (issue) => `${issue.path.join(".") || "input"}: ${issue.message}`,
          );
          throw new Error(`Invalid input for "${field.name}": ${issues.join("; ")}`);
        }
        input = parsed.data;
      }

      // The hooks as on tRPC: `beforeRequest` reads `input`, and no REST source is set here.
      const initData = await routes.operationRuntime.initDataOf(route);
      const variables =
        (await route.hooks?.beforeRequest?.(
          { input, pathParams: undefined, queryParams: undefined, body: undefined },
          initData,
        )) ?? input;

      // Without an object `output` the field is `Boolean!`, whatever the handler returns.
      const isBoolean =
        getNamedType(entities.schema.getMutationType()?.getFields()[field.name]?.type)?.name ===
        "Boolean";
      const key = field.alias || field.name;

      const answer: { data: unknown; errors?: FieldError[] } = route.handler
        ? {
            data: await route.handler(
              routes.operationRuntime.handlerOptions({ session, req }),
              variables,
            ),
          }
        : await operatorQuery(
            route.queryStructure!,
            variables as Record<string, unknown>,
            req,
            session,
            route.timeout,
          );

      // A stored procedure of the query failed: afterRequest is skipped, and its entries move
      // under this field, which stops the document as a failed procedure field does.
      if (answer.errors?.length) {
        return {
          data: { [key]: isBoolean ? false : null },
          errors: answer.errors.map((entry) => ({
            message: entry.message,
            path: [key],
            extensions: { code: entry.extensions.code, innerPath: entry.path },
          })),
        };
      }

      const output = answer.data;
      const result = route.hooks?.afterRequest
        ? await route.hooks.afterRequest({ output })
        : output;

      return {
        data: {
          [key]: isBoolean
            ? typeof result === "boolean"
              ? result
              : true
            : filterResultBySelection(result, field.selections),
        },
      };
    },

    [EntitySource.STORED_PROCEDURE]: async (
      field,
      variableValues,
      queryAnalysis,
      _req,
      session,
      _callerValues,
      mutationUnit,
    ) => {
      const sp = entities.mutationsMap[field.name];

      if (!sp) {
        throw new Error(`Stored procedure not found: ${field.name}`);
      }

      const source: QuerySource = {
        operation: {
          type: "mutation",
          name: queryAnalysis.operations[0]?.name ?? null,
          fields: [field.name],
        },
        role: session?.role,
      };
      const key = field.alias || field.name;
      // The mutation commits and rolls back the unit it hands over. A field it
      // hands none is a unit of its own.
      const unit = mutationUnit ?? createProcedureUnit();

      try {
        const called = await callStoredProcedure(
          sp,
          argumentsOf(field, entities.schema.getMutationType(), variableValues) as Record<
            string,
            string | number | boolean | null
          >,
          unit,
          source,
        );
        const result =
          called.ok && !mutationUnit ? await commitStoredProcedures(unit, source) : called;

        return {
          data: { [key]: result.ok },
          ...(!result.ok && {
            errors: [
              {
                message: result.error.message,
                path: [key],
                extensions: { code: result.error.code },
              },
            ],
          }),
        };
      } finally {
        // After a failed call or a throw. A unit that went through its commit
        // phase has nothing left to roll back.
        if (!mutationUnit) await rollbackStoredProcedures(unit, source);
      }
    },

    [EntitySource.REMOTE_SCHEMA]: async (
      field,
      _variableValues,
      _queryAnalysis,
      req,
      _session,
      callerValues,
    ) => {
      const entry = entities.remoteMutationsMap[field.name];

      if (!entry) {
        throw new Error(`Remote schema mutation not found: ${field.name}`);
      }

      const result = await proxyRemoteField(
        field,
        entry.remoteSchema,
        entry.originalFieldName,
        callerValues,
        "mutation",
        req,
      );

      return {
        data: {
          [field.alias || field.name]: result,
        },
      };
    },
  };

  // Per-role LRU cache: keyed on raw query string, one entry per query enriched in
  // place as the pipeline progresses (parse → validate → analyze). Caching validation
  // is safe because the schema and depth rule are fixed for the factory's lifetime;
  // if hot schema-reload is ever added, this cache must be dropped on reload.
  interface CachedQuery {
    document: DocumentNode;
    validationErrors?: readonly GraphQLError[];
    /** An operator document's verdict, without the depth limit: apart from a caller's. */
    operatorValidationErrors?: readonly GraphQLError[];
    /** The verdict on its directives alone: apart from both. */
    directiveErrors?: readonly GraphQLError[];
    analysis?: AnalysisResult;
  }

  /**
   * The SQL of the last request, and what its text depends on. `layout` is what
   * the caller and the operator paths set apart, the operation's resolved fields,
   * and the name and type of each definition: flattening an object or list variable
   * and binding a session's claims mint static_N definitions per request, so two
   * requests can number as many and place them differently, a caller's value where
   * the other has a claim. `reads` holds the values the builders branched on.
   */
  interface SqlMemo {
    layout: string;
    reads: Map<string, unknown>;
    queries: ReturnType<typeof generateSQL>;
  }

  // An operation's analysis is made once, at boot, and a query string's stays in
  // `queryCache`: either way one object stands for the query on every request.
  const sqlMemos = new WeakMap<AnalysisResult, SqlMemo>();

  const queryCache = new LRUCache<string, CachedQuery>({ max: 1000 });

  const pageLimits = { defaultPageSize: env.defaultPageSize, maxPageSize: env.maxPageSize };

  // Per-role pino children: roles are bounded, so the logger stops being a
  // per-request allocation after each role's first request.
  const roleLoggers = new Map<string, ReturnType<typeof logger>>();
  const logFor = (role: string | undefined) => {
    const key = role ?? "";
    const existing = roleLoggers.get(key);
    if (existing) return existing;
    const created = logger("graphql").child({ role });
    roleLoggers.set(key, created);
    return created;
  };

  // Results are merged by assignment (last write wins) and nothing here checks
  // the spec's field-merging constraints, so the overlap rule only rejects
  // queries the engine would otherwise execute — while being the one rule whose
  // cost grows quadratically with wide selection sets. introspectionLimitRule
  // keeps MaxIntrospectionDepthRule's bound, walking a fragment once per path
  // where that rule walks it again at every spread.
  const validationRules = [
    ...specifiedRules.filter(
      (rule) => rule !== OverlappingFieldsCanBeMergedRule && rule !== MaxIntrospectionDepthRule,
    ),
    introspectionLimitRule,
    reservedVariableNamesRule,
    transformDirectivesRule(entities),
  ];

  // What `assertDirectives` applies to a document that is not validated whole.
  const directiveRules = [KnownDirectivesRule, transformDirectivesRule(entities)];

  // A remote-schema field's arguments go upstream as text, so no claim is read in
  // them. Read on the first operator document: no stub entities pay for it.
  let remoteTypeNames: Set<string> | undefined;
  const isRemoteField = (parentType: string, field: string) => {
    remoteTypeNames ??= new Set(
      entities.remoteSchemas.flatMap((remote) => Object.values(remote.prefixMap.toPrefixed)),
    );
    const isRoot =
      parentType === entities.schema.getQueryType()?.name ||
      parentType === entities.schema.getMutationType()?.name;
    return (
      remoteTypeNames.has(parentType) ||
      (isRoot && entities.getResolverSource(field) === EntitySource.REMOTE_SCHEMA)
    );
  };

  // An operator document reads its `"$session.<path>"` literals as claims.
  const operatorValidationRules = [
    ...validationRules.map((rule) =>
      rule === ValuesOfCorrectTypeRule ? operatorValuesRule : rule,
    ),
    sessionClaimPositionsRule(isRemoteField),
  ];

  // undefined = unparseable query (never cached)
  const getCacheEntry = (query: string): CachedQuery | undefined => {
    const hit = queryCache.get(query);
    if (hit) return hit;
    try {
      const entry: CachedQuery = { document: parse(query) };
      queryCache.set(query, entry);
      return entry;
    } catch {
      return undefined;
    }
  };

  // These directives resolve against request values, so their verdicts change
  // the emitted SQL per request; documents carrying them are never memoized.
  const hasControlFlowDirectives = (analysis: AnalysisResult): boolean => {
    const selectionsHave = (fields: SelectionAnalysis[]): boolean =>
      fields.some(
        (field) =>
          field.directives?.some((directive) => CONTROL_FLOW_DIRECTIVES.has(directive.name)) ===
            true ||
          (field.selections !== undefined && selectionsHave(field.selections)),
      );
    return (
      analysis.operations.some(
        (operation) => operation.fields !== undefined && selectionsHave(operation.fields),
      ) || analysis.fragments.some((fragment) => selectionsHave(fragment.fields))
    );
  };

  // What the caller sent, with the defaults it declared. Not
  // `resolved.allVariables`: that also holds what the server binds (role-filter
  // constants, `$session` claims), which a prompt or a remote argument naming
  // `$static_N` would hand over.
  const callerValuesOf = (operation: OperationAnalysis, variables: Record<string, unknown>) => ({
    ...Object.fromEntries(
      (operation.variables ?? [])
        .filter((variable) => variable.defaultValue !== undefined)
        .map((variable) => [variable.name, variable.defaultValue]),
    ),
    ...variables,
  });

  // The request's variables, coerced by graphql-js to the types the document
  // declares, defaults applied. A value that does not coerce is the caller's
  // mistake, marked so: graphql-js gives its error a `cause`, which would count
  // it as internal.
  const variableValuesOf = (
    operation: OperationAnalysis,
    variables: Record<string, unknown>,
  ): VariableValues => {
    const coerced = getVariableValues(
      entities.schema,
      operation.variableDefinitions ?? [],
      variables,
    );
    if (coerced.errors) {
      markOperationError(coerced.errors[0], "client");
      throw coerced.errors[0];
    }
    return coerced.variableValues;
  };

  // A root field's arguments, read by graphql-js from the request's own document
  // and variables. Never from `resolved.allVariables`: that also holds what the
  // server binds (`static_N`), which a caller's literal "$static_0" would read.
  const argumentsOf = (
    field: SelectionAnalysis,
    rootType: GraphQLObjectType | null | undefined,
    variableValues: VariableValues,
  ): Record<string, unknown> => {
    const definition = rootType?.getFields()[field.name];
    if (!definition || !field.node) throw new Error(`No arguments for field ${field.name}`);
    return getArgumentValues(definition, field.node, variableValues);
  };

  // Keyed by an analysis's meta document, so per role and query text, and gone
  // with the analysis. Only an operation that declares no variables answers
  // every request alike.
  const metaAnswers = new WeakMap<DocumentNode, Record<string, unknown>>();

  const answerMetaFields = async (
    document: DocumentNode,
    variables: Record<string, unknown>,
  ): Promise<Record<string, unknown>> => {
    const cached = metaAnswers.get(document);
    if (cached) return cached;

    const result = await execute({ schema: entities.schema, document, variableValues: variables });
    if (result.errors?.length) throw new Error(result.errors[0]!.message);

    const data = result.data ?? {};
    const [operation] = document.definitions;
    if (operation?.kind === Kind.OPERATION_DEFINITION && !operation.variableDefinitions?.length) {
      metaAnswers.set(document, data);
    }
    return data;
  };

  const isNoDataAST = (document: DocumentNode): boolean =>
    document.definitions.some(
      (def) =>
        def.kind === "OperationDefinition" &&
        def.selectionSet.selections.some(
          (sel) => sel.kind === "Field" && sel.name.value === "_no_data",
        ),
    );

  const rejecting = <T>(reason: "syntax" | "validation", run: () => T): T => {
    try {
      return run();
    } catch (error) {
      incMetric("graphoria_graphql_rejections_total", { reason });
      throw error;
    }
  };

  const gql = {
    validationRules,
    // Check if the query is a _no_data query (AST-based, not substring)
    isNoDataQuery: (query: string) => {
      const entry = getCacheEntry(query);
      return entry ? isNoDataAST(entry.document) : false;
    },
    noDataResult: { data: { _no_data: "No data available" } },
    // `enforceDepthLimit: false` and `enforceCostLimit: false` are for
    // operator-authored queries (REST operations), which are config, not
    // attacker input. The depth verdict is never cached under them: the cache is
    // keyed on query text alone, so storing a depth-free verdict would serve a
    // caller sending the same text over the wire.
    //
    // Two flags rather than one because they are exempted for the same reason
    // but enforced in different places — the depth rule inside the memoised
    // `validate`, the cost check after it. Overloading one flag would leave the
    // REST call sites reading as if they only exempted depth.
    //
    // `operator` validates an operator document, whose `"$session.<path>"`
    // literals are claims: its depth-free verdict keeps a slot of its own, which
    // no caller's text reads.
    hasErrors: (
      query: string,
      options?: {
        enforceDepthLimit?: boolean;
        enforceCostLimit?: boolean;
        operator?: boolean;
        variables?: Record<string, unknown>;
        /** `false` for a document the boot checks: no caller sent it. */
        countRejection?: boolean;
      },
    ) => {
      const enforceDepthLimit = options?.enforceDepthLimit ?? true;
      const enforceCostLimit = options?.enforceCostLimit ?? true;
      const slot = options?.operator
        ? enforceDepthLimit
          ? undefined
          : "operatorValidationErrors"
        : enforceDepthLimit
          ? "validationErrors"
          : undefined;
      let costRejected = false;
      const entry = getCacheEntry(query);
      // Unparseable queries aren't cached; let parse surface the syntax error
      const document = entry?.document ?? rejecting("syntax", () => parse(query));

      let validationErrors = slot ? entry?.[slot] : undefined;
      if (!validationErrors) {
        const maxDepth = enforceDepthLimit ? env.maxQueryDepth : 0;
        const baseRules = options?.operator ? operatorValidationRules : validationRules;
        const rules = maxDepth > 0 ? [...baseRules, depthLimitRule(maxDepth)] : baseRules;

        validationErrors = validate(entities.schema, document, rules);
        if (entry && slot) entry[slot] = validationErrors;
      }

      // Outside the block above, and never cached: the estimate depends on the
      // request's variable values, so the same query text has different verdicts
      // for different callers. Only for a query that already typechecks — an
      // estimate drawn from a document that does not resolve against the schema
      // would bury the error that actually explains the rejection.
      let cost: number | undefined;
      if (
        enforceCostLimit &&
        validationErrors.length === 0 &&
        (env.maxQueryCost > 0 || isMetricsEnabled())
      ) {
        const scored = scoreQueryCost(
          document,
          entities.schema,
          options?.variables ?? {},
          pageLimits,
          env.maxQueryCost,
        );

        if (scored.error) {
          validationErrors = [scored.error];
          costRejected = true;
        } else {
          cost = scored.cost;
        }
      }

      if (validationErrors.length > 0 && options?.countRejection !== false) {
        incMetric("graphoria_graphql_rejections_total", {
          reason: costRejected
            ? "cost"
            : validationErrors.some(isDepthLimitError)
              ? "depth"
              : "validation",
        });
      }

      if (validationErrors.length === 0) {
        recordDocument(document, { depth: enforceDepthLimit, cost });
      }

      return {
        hasErrors: validationErrors.length > 0,
        validationErrors,
      };
    },
    // Handle the GraphQL query
    handler: async (
      query: string | AnalysisResult,
      variables: Record<string, unknown> = {},
      req?: BunRequest,
      session?: SessionContext,
      // `enforcePageLimits: false` is for operator-authored queries (REST
      // operations, cron jobs, the `gqlQuery` handed to operation hooks). They
      // are configuration, not caller input, so a page cap or the bound on the
      // values their arguments hold could only reject the operator's own
      // intent. Use `gql.operatorQuery` rather than passing this by hand.
      //
      // `timeoutMs` is the per-operation override only. Left undefined, each
      // engine stays on its own default — the pool's on Postgres and SQL
      // Server, QUERY_TIMEOUT_MS on MySQL, which has no pool-level route — so
      // an ordinary caller query is bounded without the factory resolving
      // anything.
      //
      // `readsClaims` reads an operator document's `"$session.<path>"` literals as
      // the session's claims; `operatorQuery` sets it.
      options?: {
        enforcePageLimits?: boolean;
        timeoutMs?: number;
        operationName?: string;
        readsClaims?: boolean;
      },
      // oxlint-disable-next-line typescript/no-explicit-any
    ): Promise<{ data: any; errors?: FieldError[] }> => {
      const log = logFor(session?.role);
      const startTime = Bun.nanoseconds();

      // Reuse cached analysis on repeated identical queries
      const analyzeSpan = startSpan("graphoria.analyze");
      const entry = isString(query) ? getCacheEntry(query) : undefined;
      let queryAnalysis: AnalysisResult;
      if (entry?.analysis) {
        queryAnalysis = entry.analysis;
        analyzeSpan?.setAttribute("graphoria.analysis.cached", true);
      } else {
        queryAnalysis = isString(query)
          ? rejecting("validation", () => analyzeQuery(query, entities))
          : query;
        if (entry) entry.analysis = queryAnalysis;
        analyzeSpan?.setAttribute("graphoria.analysis.cached", false);
      }
      analyzeSpan?.end();

      if (queryAnalysis.operations.length === 0) {
        return { data: {} };
      }

      const operation = rejecting("validation", () =>
        selectOperation(queryAnalysis.operations, options?.operationName),
      );
      // What follows reads the document's first operation.
      if (operation !== queryAnalysis.operations[0]) {
        queryAnalysis = { ...queryAnalysis, operations: [operation] };
      }
      // An anonymous operation is named by its root fields, exactly as the slow
      // query log names one: the document itself would carry inline literals,
      // which are caller data.
      const operationName =
        operation.name ?? (operation.fields ?? []).map((field) => field.name).join(",");
      const role = session?.role ?? schemaRole;
      if (options?.readsClaims) reserveOperationLabel(operationName);
      const recordOperation = (outcome: "success" | "error") => {
        if (!isMetricsEnabled()) return;
        const labels = {
          operation: operationName,
          type: operation.operation,
          role,
        };
        incMetric("graphoria_graphql_operations_total", { ...labels, outcome });
        observeMetric(
          "graphoria_graphql_operation_duration_seconds",
          labels,
          (Bun.nanoseconds() - startTime) / 1e9,
        );
      };
      let outcome: "success" | "error" = "success";
      const span = startSpan(`${operation.operation} ${operationName}`, {
        attributes: {
          "graphql.operation.name": operationName,
          "graphql.operation.type": operation.operation,
          "graphoria.role": role,
        },
      });

      const run = async () => {
        try {
          log.debug(
            {
              operation: operation.operation,
              name: operation.name,
              fieldCount: operation.fields?.length,
              queryLength: isString(query) ? query.length : undefined,
            },
            "graphql request",
          );

          assertVariableFields(entities.schema, operation.variableDefinitions, variables);

          const selected = resolveOperationSelections(
            operation,
            queryAnalysis.fragments,
            variables,
            entities,
          );
          if (options?.enforcePageLimits !== false) assertArgumentValues(selected, variables);

          // Single pass: validate, flatten object vars, resolve field args + session vars
          // Returns an immutable ResolvedOperation — original operation is not mutated
          const resolved = resolveVariables(
            selected,
            variables,
            session,
            options?.readsClaims,
            entities,
          );

          const metaData = operation.meta ? await answerMetaFields(operation.meta, variables) : {};

          if (operation.operation === "query") {
            // Separate auth fields, remote schema fields, and table fields
            const authFields = resolved.fields.filter(
              (field) => field.source === EntitySource.AUTH,
            );
            const remoteFields = resolved.fields.filter(
              (field) => field.source === EntitySource.REMOTE_SCHEMA,
            );
            const aiFields = resolved.fields.filter((field) => field.source === EntitySource.AI);
            const tableFields = resolved.fields.filter(
              (field) =>
                field.source !== EntitySource.AUTH &&
                field.source !== EntitySource.REMOTE_SCHEMA &&
                field.source !== EntitySource.AI,
            );

            const callerValues =
              remoteFields.length > 0 ? callerValuesOf(operation, variables) : {};

            // Each `ask` runs a whole agent loop, while the rate limiter counts
            // the request once.
            if (aiFields.length > 1) {
              throw new Error("Only one `ask` is allowed per request");
            }

            // Every `ask` is settled before any field runs, so a refused prompt costs
            // no remote call.
            const asks = aiFields.map((field) => {
              const { prompt } = argumentsOf(
                field,
                entities.schema.getQueryType(),
                variableValuesOf(operation, variables),
              );
              if (typeof prompt !== "string" || prompt.length === 0) {
                throw new Error("`prompt` (string) is required");
              }
              return { field, prompt };
            });

            // Handle auth queries (e.g. auth_me)
            let authData: Record<string, unknown> = {};
            for (const field of authFields) {
              Object.assign(authData, handleAuthMeQuery(field, session));
            }

            // Handle remote schema queries in parallel
            let remoteData: Record<string, unknown> = {};
            if (remoteFields.length > 0) {
              const remoteResults = await Promise.all(
                remoteFields.map(async (field) => {
                  const entry = entities.remoteQueriesMap[field.name];
                  if (!entry) {
                    throw new Error(`Remote schema query not found: ${field.name}`);
                  }
                  const result = await proxyRemoteField(
                    field,
                    entry.remoteSchema,
                    entry.originalFieldName,
                    callerValues,
                    "query",
                    req,
                  );
                  return { [field.alias || field.name]: result };
                }),
              );
              remoteData = remoteResults.reduce((acc, curr) => Object.assign(acc, curr), {});
            }

            // Handle AI agent queries (the `ask` field of a role granted `ai`)
            let aiData: Record<string, unknown> = {};
            for (const { field, prompt } of asks) {
              const alias = field.alias || field.name;
              audit().emit({
                action: "ai.ask",
                actor: actorFromSession(session),
                target: { kind: "ai", via: "graphql" },
                prompt,
              });
              const agentAnswer = await getAgent()(prompt, {
                role: asAgentRole(),
                roleName: role,
                session,
                req,
              });
              aiData[alias] = filterResultBySelection(agentAnswer, field.selections ?? []);
            }

            // Skip SQL generation if there are no table fields
            if (tableFields.length === 0) {
              log.debug(
                { durationMs: (Bun.nanoseconds() - startTime) / 1e6 },
                "graphql request completed (no table fields)",
              );
              return { data: { ...metaData, ...authData, ...remoteData, ...aiData } };
            }

            const tableQueryAnalysis = {
              ...queryAnalysis,
              operations: [
                {
                  ...operation,
                  fields: tableFields,
                  variables: resolved.variables,
                },
              ],
            };

            const sqlQueries = (() => {
              // Values ride as bound parameters, so a repeated query skips the
              // rebuild where its layout and the few values the builders read are
              // the same: a limit among them, checked when the SQL was built. An
              // operator's query is exempt from page limits and MySQL inlines a
              // timeout hint: both change the text, so both are part of the layout.
              const enforcePageLimits = options?.enforcePageLimits ?? true;
              const build = () =>
                generateSQL(
                  entities,
                  tableQueryAnalysis,
                  resolved.allVariables,
                  false,
                  enforcePageLimits ? pageLimits : null,
                  options?.timeoutMs,
                );

              if (hasControlFlowDirectives(queryAnalysis)) return build();

              const layout = JSON.stringify([
                enforcePageLimits,
                options?.timeoutMs,
                operation.name,
                tableFields,
                resolved.variables.map(({ name, type }) => [name, type]),
              ]);
              const memo = sqlMemos.get(queryAnalysis);

              if (
                memo?.layout === layout &&
                [...memo.reads].every(([name, value]) =>
                  Object.is(resolved.allVariables[name], value),
                )
              ) {
                return memo.queries;
              }

              const { built: queries, reads } = recordValueReads(build);
              sqlMemos.set(queryAnalysis, { layout, reads, queries });

              return queries;
            })();

            const data = await Promise.all<object>(
              sqlQueries.map(({ db, query, variablesDefinition }) =>
                executeQueryJSON(
                  query,
                  db,
                  variablesDefinition,
                  resolved.allVariables as Record<string, string | number | boolean | null>,
                  options?.timeoutMs,
                  {
                    operation: {
                      type: operation.operation,
                      name: operation.name,
                      fields: tableFields.map((field) => field.name),
                    },
                    role: session?.role,
                  },
                ),
              ),
            );

            log.debug(
              { durationMs: (Bun.nanoseconds() - startTime) / 1e6, dbCount: sqlQueries.length },
              "graphql request completed",
            );

            return {
              ...(env.queryOnResponse
                ? {
                    sqlQueries: sqlQueries.map(({ db, query }) => ({
                      db: db.name,
                      query,
                    })),
                  }
                : {}),
              data: data.reduce((acc, curr) => Object.assign(acc, curr), {
                ...metaData,
                ...authData,
                ...remoteData,
                ...aiData,
              }),
            };
          } else if (operation.operation === "mutation") {
            // Route mutation to the appropriate handler based on field source
            let results: Record<string, object> = {};
            const errors: FieldError[] = [];
            const callerValues = callerValuesOf(operation, variables);
            const variableValues = variableValuesOf(operation, variables);
            let block: ReturnType<typeof findProcedureBlock>;

            try {
              block = findProcedureBlock(resolved.fields, isUnitField, keyOf);
            } catch (error) {
              // An operator's document is configuration, and REST answers this
              // throw with a bare 400.
              if (options?.enforcePageLimits === false && error instanceof Error) {
                log.error({ operationName }, error.message);
              }
              throw error;
            }

            const unit = block && createProcedureUnit();
            const ran: { key: string; name: string; database?: string }[] = [];
            // Read when the commit or the rollback starts: it names the unit
            // fields that ran by then.
            const unitSource = (): QuerySource => ({
              operation: {
                type: "mutation",
                name: operation.name,
                fields: ran.map(({ name }) => name),
              },
              role: session?.role,
            });
            // A unit that fails keeps none of its writes, so none of its fields
            // answers true.
            const undone = (): object => Object.fromEntries(ran.map(({ key }) => [key, false]));

            try {
              for await (const [index, field] of resolved.fields.entries()) {
                const handler = field.source && mutationHandlers[field.source];

                if (!handler) {
                  throw new Error(`No resolver for mutation field "${field.name}"`);
                }

                const inUnit = isUnitField(field);
                const key = keyOf(field);

                if (inUnit) {
                  ran.push({
                    key,
                    name: field.name,
                    database: entities.mutationsMap[field.name]?.db.name,
                  });
                }

                const result = await handler(
                  field,
                  variableValues,
                  queryAnalysis,
                  req,
                  session,
                  callerValues,
                  inUnit ? unit : undefined,
                );

                results = {
                  ...results,
                  ...result.data,
                };

                if (result.errors?.length) {
                  if (inUnit) results = { ...results, ...undone() };
                  errors.push(...result.errors);
                  break;
                }

                if (unit && index === block?.last) {
                  const committed = await commitStoredProcedures(unit, unitSource());

                  if (!committed.ok) {
                    const { database, error } = committed;

                    results = { ...results, ...undone() };
                    // A COMMIT covers every call on its database: the entry sits
                    // at the last field that ran there.
                    errors.push({
                      message: error.message,
                      path: [
                        ran.findLast((unitField) => unitField.database === database)?.key ?? key,
                      ],
                      extensions: { code: error.code },
                    });
                    break;
                  }
                }
              }
            } finally {
              // After a failed field or a throw. A unit that went through its
              // commit phase has nothing left to roll back.
              if (unit) await rollbackStoredProcedures(unit, unitSource());
            }

            if (errors.length > 0) {
              outcome = "error";
              span?.setStatus("error", errors[0]!.message);
              // An entry with an `innerPath` comes from an operation that counted it.
              const { code, innerPath } = errors[0]!.extensions;
              if (!innerPath) recordProcedureFailure(code, { operation: operationName, role });
            }

            log.debug(
              { durationMs: (Bun.nanoseconds() - startTime) / 1e6 },
              "graphql request completed",
            );

            return {
              data: { ...metaData, ...results },
              ...(errors.length > 0 ? { errors } : {}),
            };
          }

          return { data: {} };
        } catch (error) {
          outcome = "error";
          span?.recordError(error);
          throw error;
        } finally {
          recordOperation(outcome);
          span?.end();
        }
      };

      // The span is entered rather than passed: the statements this operation
      // runs reach the executor through call chains that carry no span, and the
      // async context is what joins them to this one.
      return withActiveSpan(span, () => countingErrors({ operation: operationName, role }, run));
    },
  };

  // The agent's tools read through this role, so an `ask` answers with what the
  // caller's own queries would return.
  const asAgentRole = (): RoleEntities => ({ ...entities, handlers: { gql } });

  /**
   * `handler` for operator-authored queries — REST operations, cron jobs, and
   * the `gqlQuery` handed to operation hooks and handlers. Their text comes from
   * configuration, never from a caller, so page limits do not apply, and a
   * `"$session.<path>"` literal reads the session's claim.
   */
  const operatorQuery = (
    query: Parameters<typeof gql.handler>[0],
    variables?: Parameters<typeof gql.handler>[1],
    req?: Parameters<typeof gql.handler>[2],
    session?: Parameters<typeof gql.handler>[3],
    timeoutMs?: number,
  ) =>
    gql.handler(query, variables, req, session, {
      enforcePageLimits: false,
      timeoutMs,
      readsClaims: true,
    });

  /**
   * Throws on a directive that would be dropped without a word: an unknown one,
   * one where it does not go, as on a fragment, or a transform with no SQL value
   * to run on.
   * For the documents that run without being validated: a cron job's, and those
   * `gqlQuery` gets.
   */
  const assertDirectives = (query: string) => {
    const entry: CachedQuery = getCacheEntry(query) ?? { document: parse(query) };
    entry.directiveErrors ??= validate(entities.schema, entry.document, directiveRules);

    if (entry.directiveErrors.length > 0) {
      throw new Error(entry.directiveErrors.map(({ message }) => message).join("; "));
    }
  };

  /**
   * The `gqlQuery` handed to handlers, `init` and cron jobs: an operator query
   * that never has a session, so a claim it names could never be read.
   */
  const sessionlessQuery = async (
    query: string,
    variables?: Record<string, unknown>,
    req?: BunRequest,
  ) => {
    // The handler answers { data: {} } for a document that does not parse, whose
    // syntax error `parse` throws here, and for one that holds no operation.
    const { definitions } = getCacheEntry(query)?.document ?? parse(query);
    if (!definitions.some(({ kind }) => kind === Kind.OPERATION_DEFINITION)) {
      throw new Error("gqlQuery got a document that holds no operation, so it has nothing to run");
    }

    const literal = sessionLiteralOf(query);
    if (literal) {
      throw new Error(
        `gqlQuery runs without a session, so it cannot read ${literal}: read the caller's claims with caller.gqlQuery`,
      );
    }

    assertDirectives(query);

    return operatorQuery(query, variables, req);
  };

  /**
   * Throws the refusal when an operator document's layout splits its unit fields.
   * Without `variables` (an operation) it reads the fixed layout. With them (a
   * cron job) it reads the layout a request with those variables runs. Passes a
   * document it cannot analyze, expand or resolve.
   */
  const assertProcedureBlock = (
    query: string | AnalysisResult,
    variables?: Record<string, unknown>,
  ) => {
    let fields: SelectionAnalysis[];

    try {
      const analysis = isString(query) ? analyzeQuery(query, entities) : query;
      // An operator document runs its first operation.
      const [operation] = analysis.operations;

      if (operation?.operation !== "mutation") return;

      fields = variables
        ? resolveOperationSelections(operation, analysis.fragments, variables, entities).fields
        : fixedOperationFields(operation, analysis.fragments, entities);
    } catch {
      // Left to fail when it runs, as it does without this check.
      return;
    }

    findProcedureBlock(fields, isUnitField, keyOf);
  };

  return { ...gql, operatorQuery, sessionlessQuery, assertDirectives, assertProcedureBlock };
};

export type HandleGraphQLRequest = ReturnType<typeof handleGraphQLRequestFactory>;
