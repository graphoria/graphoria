import { isString, uniqBy } from "es-toolkit";

import type { RemoteRESTResolved } from "../remoteREST/types";
import type { RemoteSchemaResolved } from "../remoteSchemas/types";
import type {
  Auth,
  Database,
  MessageQueue,
  Operations,
  Permissions,
  Relationships,
  Role,
  TableFilter,
  VirtualColumns,
} from "../types/configuration";
import type { ProcedureResolver, TableColumn, TableResolver, Tables } from "../types/db";

import { getDatabaseStructure } from "./metadata/structure";
import {
  buildProcedureResolver,
  buildTableResolver,
  nameRelationsApart,
  storedProcedureKey,
} from "./transformers/data-transformers";
import { genResolverName } from "./transformers/genResolverName";

/**
 * High-level database operations that combine multiple lower-level operations
 */

/** The table a relation leads to and the columns it pairs, in whatever order they are listed. */
const relationKey = ({ schema, name, columns }: Relationships[number]) =>
  JSON.stringify([schema, name, ...columns.map((c) => [c.source, c.target]).sort()]);

export const getDatabasesStructure = async (
  databases: Database[],
  auth?: Auth,
  fetchStructure = getDatabaseStructure,
) => {
  const entities: TableResolver[] = [];
  const enhancedStoredProcedures: ProcedureResolver[] = [];
  // Taken before the exclusion and auth-table filters below, because that is the
  // only point where a name the config excludes is still visible. Resolving
  // `schema.excludedTables` against `entities` could never succeed.
  const tableNamesByDatabase: Record<string, string[]> = {};
  const storedProceduresByDatabase: Record<string, { key: string; dottedName: string }[]> = {};

  // The auth user table holds the password hash and must never be served via
  // the generated API. Its resolver key matches t.schemaName, which is always
  // computed with the default `{schema}_{name}` naming (see enrichTable).
  const authUserKey = auth?.enabled
    ? genResolverName(auth.schema ?? "auth", "user", "table")
    : undefined;

  for (const db of databases) {
    const { tables, storedProcedures } = await fetchStructure(db);

    // Every other name comparison in this file folds case. This one used not to,
    // and it is the one where a mismatch fails open: excludedTables is a
    // do-not-serve list, so a name spelled in the wrong case served the table.
    const excluded = new Set((db.schema?.excludedTables ?? []).map((name) => name.toLowerCase()));

    // Normalising the ancestor to introspected casing here is what lets the query
    // builder match it with a plain === against the entity it resolves at runtime.
    // Resolution is per-database by construction, so a cross-database ancestor
    // cannot resolve — which is correct, nothing joins across connections.
    const resolveAncestor = (ancestor: { schema: string; name: string; column: string }) => {
      const ancestorTable = tables.find(
        (a) =>
          `${ancestor.schema}_${ancestor.name}`.toLowerCase() ===
          `${a.schema}_${a.name}`.toLowerCase(),
      );

      if (!ancestorTable) {
        throw new Error(
          `Ancestor table ${ancestor.schema}_${ancestor.name} not found in database ${db.name}`,
        );
      }

      // An excluded table can never appear in a query path, so the condition could
      // only ever throw at request time. Fail at boot instead.
      if (excluded.has(ancestorTable.schemaName.toLowerCase())) {
        throw new Error(
          `Ancestor table ${ancestor.schema}_${ancestor.name} is in excludedTables and can never be in a query path`,
        );
      }

      const column = ancestorTable.columns.find(
        (c) => c.name.toLowerCase() === ancestor.column.toLowerCase(),
      );

      if (!column) {
        throw new Error(
          `Ancestor column ${ancestor.column} not found in table ${ancestorTable.name}`,
        );
      }

      return { schema: ancestorTable.schema, name: ancestorTable.name, column: column.name };
    };

    tableNamesByDatabase[db.name] = tables.map((t) => t.schemaName);
    storedProceduresByDatabase[db.name] = storedProcedures.map((sp) => ({
      key: storedProcedureKey(sp),
      dottedName: sp.dottedName,
    }));

    const tablesToAdd = tables
      .reduce<Tables>((acc, t) => {
        if (authUserKey && t.schemaName === authUserKey) return acc;
        if (excluded.has(t.schemaName.toLowerCase())) return acc;

        // A database can hold one key under two names, and each would serve the same field.
        t.foreignKeys = uniqBy(t.foreignKeys, relationKey);

        const tableOverride = db.schema?.database[t.schemaName];

        if (!tableOverride) {
          acc.push(t);

          return acc;
        }

        if (tableOverride.description !== undefined) {
          t.tableDescription = tableOverride.description;
        }

        for (const [colName, desc] of Object.entries(tableOverride.columnDescriptions)) {
          const column = t.columns.find((col) => col.name.toLowerCase() === colName.toLowerCase());
          if (column) column.description = desc;
        }

        if (tableOverride.columns.length) {
          // Mix database columns with virtual columns from configuration
          t.columns = [...t.columns, ...tableOverride.columns] as TableColumn[];
        }

        if (tableOverride.relationships.length) {
          const additionalForeignKeys = tableOverride.relationships.map((fk) => {
            const toTable = tables.find(
              (t) =>
                `${fk.schema}_${fk.name}`.toLowerCase() === `${t.schema}_${t.name}`.toLowerCase(),
            );

            if (!toTable) {
              throw new Error(`Referenced table ${fk.schema}_${fk.name} not found`);
            }

            return {
              dashedName: `${fk.schema}_${fk.name}`,
              schema: toTable.schema,
              name: toTable.name,
              columns: fk.columns.map((c) => {
                const target = toTable.columns.find(
                  (col) => col.name.toLowerCase() === c.target.toLowerCase(),
                );

                if (!target) {
                  throw new Error(
                    `Referenced column ${c.target} not found in table ${toTable.name}`,
                  );
                }

                const tableColumn = t.columns.find(
                  (col) => col.name.toLowerCase() === c.source.toLowerCase(),
                );

                if (!tableColumn) {
                  throw new Error(`Column ${c.source} not found in table ${t.name}`);
                }

                return {
                  source: tableColumn.name,
                  target: target.name,
                };
              }),
              conditions: (fk.conditions ?? []).map((cond) => {
                const ancestor = cond.ancestor
                  ? { ancestor: resolveAncestor(cond.ancestor) }
                  : undefined;

                if (cond.source !== undefined) {
                  const sourceColumn = t.columns.find(
                    (col) => col.name.toLowerCase() === cond.source!.toLowerCase(),
                  );

                  if (!sourceColumn) {
                    throw new Error(`Condition column ${cond.source} not found in table ${t.name}`);
                  }

                  return { ...cond, ...ancestor, source: sourceColumn.name };
                }

                const targetColumn = toTable.columns.find(
                  (col) => col.name.toLowerCase() === cond.target!.toLowerCase(),
                );

                if (!targetColumn) {
                  throw new Error(
                    `Condition column ${cond.target} not found in table ${toTable.name}`,
                  );
                }

                return { ...cond, ...ancestor, target: targetColumn.name };
              }),
            };
          });

          const declared = new Set(additionalForeignKeys.map(relationKey));

          t.foreignKeys = [
            ...t.foreignKeys.filter((fk) => !declared.has(relationKey(fk))),
            ...additionalForeignKeys,
          ];
        }

        acc.push(t);

        return acc;
      }, [])
      .map((t) => buildTableResolver(tables, t, db));

    const storedProceduresToAdd = storedProcedures.map((sp) =>
      buildProcedureResolver(sp, db, db.schema?.storedProcedures ?? {}),
    );

    entities.push(...tablesToAdd);
    enhancedStoredProcedures.push(...storedProceduresToAdd);
  }

  return {
    tables: nameRelationsApart(entities),
    storedProcedures: enhancedStoredProcedures,
    tableNamesByDatabase,
    storedProceduresByDatabase,
  };
};

export type EntitiesOfRole = {
  tables: TableResolver[];
  storedProcedures: ProcedureResolver[];
  queues: MessageQueue[];
  operations: Operations;
  remoteSchemas: RemoteSchemaResolved[];
  remoteREST: RemoteRESTResolved[];
  ai?: boolean;
};

/**
 * Filters an array-shaped collection by a role's permission entry: `"ALL"`
 * keeps everything, a `string[]` keeps items whose name (case-insensitive) is
 * listed, anything else (undefined / malformed) keeps nothing. RBAC fails
 * closed — an unrecognized permission shape grants no access.
 */
const filterByPermission = <T>(
  items: T[],
  permission: "ALL" | string[] | undefined,
  getName: (item: T) => string,
): T[] => {
  if (permission === "ALL") return items;
  if (!Array.isArray(permission)) return [];
  const allowed = permission.map((name) => name.toLowerCase());
  return items.filter((item) => allowed.includes(getName(item).toLowerCase()));
};

/**
 * Record-keyed counterpart of {@link filterByPermission} for name-keyed
 * collections (operations). Same `"ALL"` / allowlist / fail-closed rule.
 */
const filterRecordByPermission = <T>(
  items: Record<string, T>,
  permission: "ALL" | string[] | undefined,
): Record<string, T> => {
  if (permission === "ALL") return items;
  if (!Array.isArray(permission)) return {};
  const allowed = permission.map((name) => name.toLowerCase());
  return Object.fromEntries(
    Object.entries(items).filter(([name]) => allowed.includes(name.toLowerCase())),
  );
};

/**
 * Queue counterpart of {@link filterByPermission}. The record form grants a
 * queue by name, whole (`"ALL"`) or down to the publishers and subscribers it
 * lists: the role gets a copy of the queue holding only those, so its schema
 * has no field for the rest. The configured queue, which the runtime connects
 * and consumes, keeps all of them.
 */
const filterQueuesByPermission = (
  queues: MessageQueue[],
  permission: Role["queues"],
): MessageQueue[] => {
  if (isString(permission) || Array.isArray(permission)) {
    return filterByPermission(queues, permission, (queue) => queue.name);
  }

  const grants = new Map(
    Object.entries(permission).map(([name, grant]) => [name.toLowerCase(), grant] as const),
  );

  return filterByPermission(queues, [...grants.keys()], (queue) => queue.name).map((queue) => {
    const grant = grants.get(queue.name.toLowerCase())!;

    if (grant === "ALL") return queue;

    return {
      ...queue,
      publishers: filterRecordByPermission(queue.publishers, grant.publishers),
      subscribers: filterRecordByPermission(queue.subscribers, grant.subscribers),
      exchanges: queue.exchanges.map((exchange) => ({
        ...exchange,
        publishers: filterByPermission(exchange.publishers, grant.publishers, (p) => p.name),
      })),
      queues: filterByPermission(queue.queues, grant.subscribers, (s) => s.name),
    };
  });
};

export const sourcesForEachRole = (
  tables: TableResolver[],
  storedProcedures: ProcedureResolver[],
  queues: MessageQueue[],
  operations: Operations,
  permissionsMapping: Permissions = {},
  remoteSchemas: RemoteSchemaResolved[] = [],
  remoteREST: RemoteRESTResolved[] = [],
) =>
  Object.entries(permissionsMapping).reduce<Record<string, EntitiesOfRole>>(
    (acc, [role, permissions]) => {
      // Lowercase-keyed view of permissions.tables so filter and column lookup
      // see the same normalized shape. Without this, an uppercase permission
      // key would pass the filter step but crash the column-allowlist lookup.
      const permissionsTablesByLowerKey = !isString(permissions.tables)
        ? Object.fromEntries(
            Object.entries(permissions.tables).map(([k, v]) => [k.toLowerCase(), v]),
          )
        : null;

      // Object-form permissions list the allowed tables as keys; "ALL" (the only
      // string form left after zod normalization) keeps every table.
      const allowedTables = filterByPermission(
        tables,
        permissionsTablesByLowerKey ? Object.keys(permissionsTablesByLowerKey) : "ALL",
        (t) => t.resolverName,
      );

      const filteredTables: TableResolver[] = allowedTables.map((t) => {
        let allowedColumns: VirtualColumns = t.columns as VirtualColumns;
        let rolePermission: TableFilter | undefined;

        if (permissionsTablesByLowerKey) {
          const tablePerm = permissionsTablesByLowerKey[t.resolverName.toLowerCase()]!;

          if (isString(tablePerm.columns) && tablePerm.columns === "ALL") {
            allowedColumns = t.columns as VirtualColumns;
          } else {
            const columnsList = tablePerm.columns.map((col: string) => col.toLowerCase());

            allowedColumns = t.columns.filter((c) =>
              columnsList.includes(c.name.toLowerCase()),
            ) as VirtualColumns;
          }

          rolePermission = { filter: tablePerm.filter, orderBy: tablePerm.orderBy };
        }

        return {
          ...t,
          columns: allowedColumns,
          allColumns: t.columns,
          rolePermission,
          relationships: t.relationships.filter(
            (fk) =>
              allowedTables.find((t) => t.resolverName === fk.fromInternalName) &&
              allowedTables.find((t) => t.resolverName === fk.toInternalName),
          ),
          relationshipsReversed: t.relationshipsReversed.filter(
            (fk) =>
              allowedTables.find((t) => t.resolverName === fk.fromInternalName) &&
              allowedTables.find((t) => t.resolverName === fk.toInternalName),
          ),
        };
      });

      const filteredStoredProcedures = filterByPermission(
        storedProcedures,
        permissions.storedProcedures,
        (sp) => sp.name,
      );

      const filteredQueues = filterQueuesByPermission(queues, permissions.queues);

      const filteredOperations = filterRecordByPermission(operations, permissions.operations);

      const filteredRemoteSchemas = filterByPermission(
        remoteSchemas,
        permissions.remoteSchemas,
        (rs) => rs.config.name,
      );

      const filteredRemoteREST = filterByPermission(
        remoteREST,
        permissions.remoteREST,
        (rr) => rr.config.name,
      );

      acc[role] = {
        tables: filteredTables,
        storedProcedures: filteredStoredProcedures,
        queues: filteredQueues,
        operations: filteredOperations,
        remoteSchemas: filteredRemoteSchemas,
        remoteREST: filteredRemoteREST,
        ai: permissions.ai === true,
      };

      return acc;
    },
    {},
  );
