import { SQL } from "bun";

import type { BunSQLConnectionOptions, ServerConnection } from "../../../config";
import type { VariableDefinition } from "../../../analyzeQuery/types";
import type { Database } from "../../../types/configuration";
import type { ProcedureResolver } from "../../../types/db";
import type { ProcedureUnit } from "../../core/procedureTransaction";

import { BunSQLConnectionOptionsZod } from "../../../config/types/db";
import { databasesConnections } from "../../../singletons/databases";
import { orderProcedureArguments } from "../../core/procedure-arguments";
import { PROCEDURE_ERROR_MESSAGES, ProcedureCallError } from "../../core/procedureErrors";
import { resolveProcedureDeadline } from "../../core/procedureTransaction";
import { getProcedureTimeoutMs } from "../../../singletons/queryTimeout";
import { toMySQLPlaceholders } from "./placeholders";
import { openProcedureSession } from "./procedureSession";

// Every pool bound comes from the schema, which is the only place they are
// declared and documented. Repeating them here as `?? n` fallbacks let the
// documented default and the applied one drift apart, differently per engine.
//
// Defaults are overlaid rather than re-parsed: `connectionOptions` is an
// undiscriminated union of the two engine shapes, so an object can arrive
// already validated against the other one, and a strict re-parse would reject
// it at boot.
export const poolOptions = (db: Database) => {
  const opts = {
    ...BunSQLConnectionOptionsZod.parse({}),
    ...(db.connectionOptions as BunSQLConnectionOptions | undefined),
  };

  // Only a "mysql" database is routed here, and its connection is a server's.
  const connection = db.connection as ServerConnection;

  return {
    host: connection.host,
    port: connection.port,
    username: connection.user,
    password: connection.password,
    database: connection.database,
    adapter: "mysql" as const,
    max: opts.max,
    idleTimeout: opts.idleTimeout,
    connectionTimeout: opts.connectionTimeout,
    maxLifetime: opts.maxLifetime,
    tls: opts.tls,
    allowPublicKeyRetrieval: opts.allowPublicKeyRetrieval,
    prepare: opts.prepare,
    bigint: opts.bigint,
  };
};

export const getPool = async (db: Database) => {
  const pool = new SQL(poolOptions(db));

  await pool.connect(); // Connect to the database

  return pool;
};

export const getPoolSingleton = async (db: Database) => databasesConnections[db.name] as SQL;

export const executeQueryFactory =
  (singleQuery = false) =>
  async <T>(
    query: string,
    db: Database,
    variablesDefinition: VariableDefinition[] = [],
    values: Record<string, unknown> = {},
  ) => {
    const pool = singleQuery ? await getPool(db) : await getPoolSingleton(db);

    // Bun's MySQL adapter binds `?` positionally; the builders emit `$n`.
    const bound = toMySQLPlaceholders(query, variablesDefinition, values);

    const result = await pool.unsafe<T>(bound.query, bound.params);

    if (singleQuery) {
      await pool.close();
    }

    return result;
  };

export const executeQuery = executeQueryFactory();
export const executeQuerySingle = executeQueryFactory(true);

export const executeQueryJSONFactory =
  (singleQuery = false) =>
  async <T>(
    query: string,
    db: Database,
    variablesDefinition: VariableDefinition[] = [],
    values: Record<string, unknown> = {},
  ) => {
    const result = await (singleQuery ? executeQuerySingle : executeQuery)<[{ json_result: T }]>(
      query,
      db,
      variablesDefinition,
      values,
    );

    return result[0].json_result as T;
  };

export const executeQueryJSON = executeQueryJSONFactory();
export const executeQueryJSONSingle = executeQueryJSONFactory(true);

export const callStoredProcedure = async (
  sp: ProcedureResolver,
  variables: Record<string, unknown>,
  unit: ProcedureUnit,
): Promise<void> => {
  const verb = sp.type === "procedure" ? "CALL" : sp.type === "function" ? "SELECT" : null;
  if (!verb) {
    throw new ProcedureCallError("INTERNAL_ERROR", PROCEDURE_ERROR_MESSAGES.INTERNAL_ERROR, {
      cause: new Error(`unsupported routine kind: ${sp.type}`),
    });
  }

  const args = orderProcedureArguments(sp, variables);

  // Bun's MySQL adapter binds `?` positionally.
  const bound = toMySQLPlaceholders(
    `${verb} ${sp.dottedQuotedName}(${args.map((_, i) => `$${i + 1}`).join(", ")});`,
    args,
    variables,
  );

  await unit.call({
    database: sp.db!.name,
    procedure: sp.dottedName,
    dbType: "mysql",
    transactional: sp.transactional,
    // The pool sets no bound of its own on this engine.
    deadlineMs: resolveProcedureDeadline(sp.timeoutMs, getProcedureTimeoutMs(), 0),
    statement: { text: bound.query, params: bound.params },
    open: async (context) =>
      openProcedureSession(
        await getPoolSingleton(sp.db!),
        { transactional: sp.transactional },
        context,
      ),
  });
};
