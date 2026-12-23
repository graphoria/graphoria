import { SQL } from "bun";

import type { BunSQLConnectionOptions, ServerConnection } from "../../../config";
import type { VariableDefinition } from "../../../analyzeQuery/types";
import type { Database } from "../../../types/configuration";
import type { ProcedureResolver } from "../../../types/db";
import type { ProcedureUnit } from "../../core/procedureTransaction";

import { BunSQLConnectionOptionsZod } from "../../../config/types/db";
import { databasesConnections } from "../../../singletons/databases";
import { wrapIdentifierPG } from "../../common";
import { argumentNameOf, orderProcedureArguments } from "../../core/procedure-arguments";
import { PROCEDURE_ERROR_MESSAGES, ProcedureCallError } from "../../core/procedureErrors";
import { resolveProcedureDeadline } from "../../core/procedureTransaction";
import { getProcedureTimeoutMs, getQueryTimeoutMs } from "../../../singletons/queryTimeout";
import { openProcedureSession } from "./procedureSession";

// Every pool bound comes from the schema, which is the only place they are
// declared and documented. Repeating them here as `?? n` fallbacks let the
// documented default and the applied one drift apart, differently per engine.
//
// Defaults are overlaid rather than re-parsed: `connectionOptions` is an
// undiscriminated union of the two engine shapes, so an object can arrive
// already validated against the other one, and a strict re-parse would reject
// it at boot.
export const poolOptions = (db: Database, timeoutMs: number = getQueryTimeoutMs()) => {
  const opts = {
    ...BunSQLConnectionOptionsZod.parse({}),
    ...(db.connectionOptions as BunSQLConnectionOptions | undefined),
  };

  // Only a "pg" database is routed here, and its connection is a server's.
  const connection = db.connection as ServerConnection;

  return {
    host: connection.host,
    port: connection.port,
    user: connection.user,
    password: connection.password,
    database: connection.database,
    max: opts.max,
    idleTimeout: opts.idleTimeout,
    connectionTimeout: opts.connectionTimeout,
    maxLifetime: opts.maxLifetime,
    tls: opts.tls,
    prepare: opts.prepare,
    bigint: opts.bigint,
    // Applied once per pooled connection rather than per query, so it bounds
    // everything that runs on the connection — auth and introspection included
    // — at no per-query cost. Omitted at 0 rather than sent as "0", which
    // Postgres reads as unlimited but still costs a round trip to set.
    ...(timeoutMs > 0 ? { connection: { statement_timeout: String(timeoutMs) } } : {}),
  };
};

/** The bound the pool already applies, so the executor can tell an override from the default. */
export const poolStatementTimeoutMs = (db: Database) =>
  Number(poolOptions(db).connection?.statement_timeout ?? 0);

export const getPool = async (db: Database) => {
  const pool = new SQL(poolOptions(db));

  await pool.connect(); // Connect to the database

  return pool;
};

export const getPoolSingleton = async (db: Database) => databasesConnections[db.name] as SQL;

/**
 * Runs one generated statement as a prepared one. `unsafe` prepares only a
 * statement with parameters: without any it uses the simple protocol, and
 * PostgreSQL parses and plans the text again on every call. A tagged template
 * is prepared either way, and still follows the pool's `prepare` option.
 */
const runStatement = <T>(sql: SQL, query: string, params: unknown[]) => {
  if (params.length > 0) return sql.unsafe<T>(query, params);

  // Bun refuses an enumerable `raw`, which a real template never has.
  const template = Object.defineProperty([query], "raw", { value: [query] });

  return sql<T>(template as unknown as TemplateStringsArray);
};

// A timeout other than the pool's own has to be set on a connection, which
// means pinning one for the duration. Only an override pays for that.
const executeReserved = async <T>(
  pool: SQL,
  timeoutMs: number,
  query: string,
  params: unknown[],
) => {
  // SET takes no bind parameters, so the value is interpolated. It is an
  // integer from the config schema; re-checked here so a widened type upstream
  // cannot turn this line into an injection point.
  if (!Number.isInteger(timeoutMs) || timeoutMs < 0) {
    throw new Error(`Invalid statement timeout: ${timeoutMs}`);
  }

  const reserved = await pool.reserve();

  try {
    await reserved.unsafe(`SET statement_timeout = ${timeoutMs}`);

    return await runStatement<T>(reserved, query, params);
  } finally {
    // The connection goes back to the pool carrying the pool's default again,
    // not this query's override.
    await reserved.unsafe("RESET statement_timeout");
    await reserved.release();
  }
};

export const executeQueryFactory =
  (singleQuery = false) =>
  async <T>(
    query: string,
    db: Database,
    variablesDefinition: VariableDefinition[],
    values: Record<string, unknown> = {},
    timeoutMs?: number,
  ) => {
    const pool = singleQuery ? await getPool(db) : await getPoolSingleton(db);
    const params = variablesDefinition.map((v) => values[v.name]);

    const override = timeoutMs !== undefined && timeoutMs !== poolStatementTimeoutMs(db);

    const result = override
      ? await executeReserved<T>(pool, timeoutMs, query, params)
      : await runStatement<T>(pool, query, params);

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
    timeoutMs?: number,
  ) => {
    const result = await (singleQuery ? executeQuerySingle : executeQuery)<[{ json_result: T }]>(
      query,
      db,
      variablesDefinition,
      values,
      timeoutMs,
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
  const verb = sp.type === "function" ? "SELECT * FROM" : sp.type === "procedure" ? "CALL" : null;
  if (!verb) {
    throw new ProcedureCallError("INTERNAL_ERROR", PROCEDURE_ERROR_MESSAGES.INTERNAL_ERROR, {
      cause: new Error(`unsupported routine kind: ${sp.type}`),
    });
  }

  const args = orderProcedureArguments(sp, variables);

  const placeholders = args.map(({ name }, i) => {
    const parameter = sp.parameters.find((p) => argumentNameOf(p.name) === name);
    const type = parameter?.dataType;
    // Bun encodes a string bound to a json parameter: the routine would get one JSON string.
    const value = type === "json" || type === "jsonb" ? `$${i + 1}::text::${type}` : `$${i + 1}`;
    // By position, a value fills the first parameter still free. That is its own
    // only while every parameter before it has a value: the others go by name.
    return parameter?.ordinalPosition === i + 1
      ? value
      : `${wrapIdentifierPG(parameter?.name ?? name)} => ${value}`;
  });

  const statement = {
    text: `${verb} ${sp.dottedQuotedName}(${placeholders.join(", ")});`,
    // As text, as when every argument was a string: Bun binds a JS integer as
    // `integer`, which a `smallint` argument does not take, and text takes the routine's type.
    params: args.map(({ name }) => {
      const value = variables[name];
      return value == null ? value : String(value);
    }),
  };

  await unit.call({
    database: sp.db!.name,
    procedure: sp.dottedName,
    dbType: "pg",
    transactional: sp.transactional,
    deadlineMs: resolveProcedureDeadline(
      sp.timeoutMs,
      getProcedureTimeoutMs(),
      poolStatementTimeoutMs(sp.db!),
    ),
    statement,
    open: async (context) =>
      openProcedureSession(
        await getPoolSingleton(sp.db!),
        { transactional: sp.transactional },
        context,
      ),
  });
};
