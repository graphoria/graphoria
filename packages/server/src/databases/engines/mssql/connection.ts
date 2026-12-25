import { isString } from "es-toolkit";
import { BigInt, ConnectionPool, Decimal, Float, Int, NVarChar, Numeric, VarChar } from "mssql";

import type { Request } from "mssql";

import type { MSSQLConnectionOptions, ServerConnection } from "../../../config";
import type { VariableDefinition } from "../../../analyzeQuery/types";
import type { Database } from "../../../types/configuration";
import type { ProcedureResolver } from "../../../types/db";
import type { ProcedureUnit } from "../../core/procedureTransaction";
import type { ProcedureRpc } from "./procedureSession";

import { MSSQLConnectionOptionsZod } from "../../../config/types/db";
import { databasesConnections } from "../../../singletons/databases";
import { getProcedureTimeoutMs, getQueryTimeoutMs } from "../../../singletons/queryTimeout";
import { isAscii } from "../../../utils/isAscii";
import { fitsCodePage } from "../../core/codePage";
import { resolveProcedureDeadline } from "../../core/procedureTransaction";
import { openProcedureSession } from "./procedureSession";

// Every pool bound comes from the schema, which is the only place they are
// declared and documented. Repeating them here as `?? n` fallbacks let the
// documented default and the applied one drift apart, differently per engine.
//
// Defaults are overlaid rather than re-parsed: `connectionOptions` is an
// undiscriminated union of the two engine shapes, and an object carrying
// nothing MSSQL-specific — `{}` included — validates against the Bun SQL shape
// even on an MSSQL database. A strict re-parse of one of those would reject the
// Bun SQL keys and take the server down at boot.
export const poolOptions = (db: Database, timeoutMs: number = getQueryTimeoutMs()) => {
  // Only a "mssql" database is routed here, and its connection is a server's.
  const ci = db.connection as ServerConnection;
  const raw = db.connectionOptions as MSSQLConnectionOptions | undefined;

  const defaults = MSSQLConnectionOptionsZod.parse({});
  const opts = { ...defaults, ...raw, pool: { ...defaults.pool, ...raw?.pool } };

  return {
    server: ci.host,
    port: ci.port,
    user: ci.user,
    password: ci.password,
    database: ci.database,
    connectionTimeout: opts.connectionTimeout * 1000,
    // Only an omitted key falls through to the resolved timeout: reading it off
    // `opts` cannot tell an operator who set 30 from Zod defaulting to 30, and
    // silently overriding the first would break the slow report it was raised
    // for. Seconds there, milliseconds here.
    requestTimeout: raw?.requestTimeout !== undefined ? raw.requestTimeout * 1000 : timeoutMs,
    // These three keep their code fallbacks rather than the schema's. Two of
    // them default the opposite way there, so taking the schema value would
    // turn certificate validation on and trusted connections off for every
    // deployment that omits `connectionOptions` — a change to how a connection
    // is secured, not to how the pool is sized.
    options: {
      encrypt: raw?.encrypt ?? false,
      trustServerCertificate: raw?.trustServerCertificate ?? true,
      trustedConnection: raw?.trustedConnection ?? true,
    },
    pool: {
      max: opts.pool.max,
      min: opts.pool.min,
      idleTimeoutMillis: opts.pool.idleTimeout * 1000,
      acquireTimeoutMillis: opts.pool.acquireTimeout * 1000,
    },
    parseJSON: opts.parseJSON,
  };
};

/** The bound the pool already applies, so the executor can tell an override from the default. */
export const poolRequestTimeoutMs = (db: Database) => poolOptions(db).requestTimeout;

// `ConnectionPool.request` takes per-request overrides from mssql 12.7.0, which
// is what the workspace pins, but `@types/mssql@12.3.0` still declares it with
// no parameter. Narrowed to the one key used rather than cast wholesale, so the
// day the types catch up this stops compiling and can be deleted.
//
// Not interchangeable with assigning `request.timeout`: that property does not
// exist, and the pool default is used instead.
type PoolWithRequestOverrides = {
  request(overrides: { requestTimeout: number }): ReturnType<ConnectionPool["request"]>;
};

const requestWithTimeout = (pool: ConnectionPool, timeoutMs: number) =>
  (pool as unknown as PoolWithRequestOverrides).request({ requestTimeout: timeoutMs });

export const getPool = async (db: Database) => {
  const pool = new ConnectionPool(poolOptions(db));

  await pool.connect(); // Connect to the database

  while (!pool.connected) {
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }

  return pool;
};

export const getPoolSingleton = async (db: Database) =>
  databasesConnections[db.name] as ConnectionPool;

const MAX_INT = 2 ** 31 - 1;

// The most significant digits of a decimal that a JS number keeps. A fixed
// precision also leaves one plan per scale, not one per value's width.
const DECIMAL_PRECISION = 15;

// A whole number keeps an integer type, the only kind OFFSET and FETCH take. A
// fraction is a Decimal where it fits: a Float 0.1 does not equal the 0.1 a
// `real` column holds.
const numberType = (value: number) => {
  if (Number.isInteger(value)) {
    if (value >= -MAX_INT - 1 && value <= MAX_INT) return Int();
    return Number.isSafeInteger(value) ? BigInt() : Float();
  }

  // The shortest digits that read back as this number: 10.5 is "1.05e+1".
  const [mantissa = "", exponent] = value.toExponential().split("e");
  const digits = mantissa.replace(/\D/g, "").length;
  const scale = digits - 1 - Number(exponent);

  return digits <= DECIMAL_PRECISION && scale <= DECIMAL_PRECISION
    ? Decimal(DECIMAL_PRECISION, scale)
    : Float();
};

const CODE_PAGES_IN_USE = `
  SELECT CONVERT(int, COLLATIONPROPERTY(
    CONVERT(sysname, DATABASEPROPERTYEX(DB_NAME(), 'Collation')), 'CodePage'
  )) AS codePage
  UNION
  SELECT CONVERT(int, COLLATIONPROPERTY(COLLATION_NAME, 'CodePage'))
  FROM INFORMATION_SCHEMA.COLUMNS
  WHERE DATA_TYPE IN ('char', 'varchar', 'text')`;

const codePages = new WeakMap<ConnectionPool, Promise<number | null | undefined>>();

// The database's code page, unless a column uses another: the server converts a
// VarChar to the page of the column it is compared with, and 'é' finds a Cyrillic 'e'.
const onlyCodePage = (pool: ConnectionPool) => {
  let codePage = codePages.get(pool);

  if (!codePage) {
    codePage = pool
      .request()
      .query<{ codePage: number | null }>(CODE_PAGES_IN_USE)
      .then(({ recordset }) => (recordset.length === 1 ? recordset[0]?.codePage : undefined));
    codePage.catch(() => codePages.delete(pool));
    codePages.set(pool, codePage);
  }

  return codePage;
};

// VarChar replaces what the database's code page lacks with `?`, so such a string
// needs NVarChar. Any other keeps VarChar: under a `SQL_*` collation, the installer's
// default, an NVarChar compared with a varchar column scans its index, and matches by
// other rules ('strasse' finds 'straße').
const stringType = (value: string, codePage: number | null | undefined) =>
  fitsCodePage(value, codePage) ? VarChar() : NVarChar();

// SQL Server converts a number to these beside a column of one, and the column
// beside any other number.
const NUMBER_CONVERTED_TYPES = new Set(["datetime", "smalldatetime"]);

/**
 * A statement that converts the values a filter compares with a column of another
 * type, so that SQL Server refuses one that does not fit before it reads a row. In
 * the query, its plan may convert them after, and the error in place of no rows
 * would tell the caller of a row the role's filter hides.
 */
const conversions = (
  variablesDefinition: VariableDefinition[],
  params: Record<string, unknown>,
): string => {
  const converted = new Map<string, string>();

  const assignments = variablesDefinition.flatMap(({ name, comparedWith = [] }, index) =>
    comparedWith.flatMap((type) => {
      const value = params[name];
      if (!isString(value) && !(typeof value === "number" && NUMBER_CONVERTED_TYPES.has(type))) {
        return [];
      }

      const variable = converted.get(type) ?? `@converted${converted.size}`;
      converted.set(type, variable);
      return `${variable} = @${index + 1}`;
    }),
  );

  if (assignments.length === 0) return "";

  const declared = [...converted].map(([type, variable]) => `${variable} ${type}`);
  // An overflow would end its own statement alone, and the query would still run.
  return `SET XACT_ABORT ON; DECLARE ${declared.join(", ")}; SELECT ${assignments.join(", ")}; `;
};

export const executeQueryFactory =
  (singleQuery = false) =>
  async <T>(
    query: string,
    db: Database,
    variablesDefinition: VariableDefinition[] = [],
    params: Record<string, unknown> = {},
    timeoutMs?: number,
  ) => {
    const pool = singleQuery ? await getPool(db) : await getPoolSingleton(db);

    while (!pool!.connected) {
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }

    const beyondAscii = variablesDefinition.some(({ name }) => {
      const value = params[name];
      return isString(value) && !isAscii(value);
    });
    const codePage = beyondAscii ? await onlyCodePage(pool) : undefined;

    const request =
      timeoutMs !== undefined && timeoutMs !== poolRequestTimeoutMs(db)
        ? requestWithTimeout(pool!, timeoutMs)
        : pool!.request();

    variablesDefinition.forEach((v, i) => {
      const varName = (i + 1).toString();
      const varValue = params[v.name];

      if (isString(varValue)) {
        request.input(varName, stringType(varValue, codePage), varValue);
      } else if (typeof varValue === "number") {
        request.input(varName, numberType(varValue), varValue);
      } else if (typeof varValue === "boolean") {
        request.input(varName, Int, varValue ? 1 : 0);
      }
    });

    const result = await request.query<T>(conversions(variablesDefinition, params) + query);

    if (singleQuery) {
      await pool.close();
    }

    return result.recordset;
  };

export const executeQuery = executeQueryFactory();
export const executeQuerySingle = executeQueryFactory(true);

export const executeQueryJSONFactory =
  (singleQuery = false) =>
  async <T>(
    query: string,
    db: Database,
    variablesDefinition: VariableDefinition[] = [],
    params: Record<string, unknown> = {},
    timeoutMs?: number,
  ): Promise<T> => {
    const result = await (singleQuery ? executeQuerySingle : executeQuery)(
      query,
      db,
      variablesDefinition,
      params,
      timeoutMs,
    );

    return result[0] as T;
  };

export const executeQueryJSON = executeQueryJSONFactory();
export const executeQueryJSONSingle = executeQueryJSONFactory(true);

const bindProcedureInputs = (
  request: Request,
  sp: ProcedureResolver,
  variables: Record<string, unknown>,
) => {
  for (const [key, value] of Object.entries(variables)) {
    const paramFound = sp.parameters.find((p) => p.name === `@${key}`);

    if (paramFound?.dataType === "varchar") {
      request.input(key, VarChar(paramFound.maxLength), value);
    } else if (paramFound?.dataType === "nvarchar") {
      request.input(
        key,
        paramFound.maxLength > -1 ? NVarChar(paramFound.maxLength) : NVarChar(),
        value,
      );
    } else if (paramFound?.dataType === "numeric") {
      request.input(key, Numeric(paramFound.precision, paramFound.scale), value);
    } else if (paramFound?.dataType === "decimal") {
      request.input(key, Decimal(paramFound.precision, paramFound.scale), value);
    } else if (paramFound?.dataType === "int") {
      request.input(key, Int, value);
    } else {
      request.input(key, value);
    }
  }
};

export const callStoredProcedure = async (
  sp: ProcedureResolver,
  variables: Record<string, unknown> = {},
  unit: ProcedureUnit,
): Promise<void> => {
  await unit.call<ProcedureRpc>({
    database: sp.db!.name,
    procedure: sp.dottedName,
    dbType: "mssql",
    transactional: sp.transactional,
    deadlineMs: resolveProcedureDeadline(
      sp.timeoutMs,
      getProcedureTimeoutMs(),
      poolRequestTimeoutMs(sp.db!),
    ),
    statement: {
      // Unquoted on purpose: tedious sends this as the TDS RPC procedure name,
      // never as SQL text, so reserved words need no delimiting here.
      name: sp.dottedName,
      bind: (request) => bindProcedureInputs(request, sp, variables),
    },
    open: async (context) =>
      openProcedureSession(
        await getPoolSingleton(sp.db!),
        { transactional: sp.transactional },
        context,
      ),
  });
};
