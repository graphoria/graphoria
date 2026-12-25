import type { z } from "zod";

import type { StoredProcedureConfigZod } from "../../config/types/db";
import type { Database, Relationships } from "../../types/configuration";
import type {
  RelationshipResolver,
  StoredProcedure,
  Table,
  TableResolver,
  Tables,
} from "../../types/db";

import { qualifiedNameFp } from "../common";
import { genResolverName } from "./genResolverName";
import { columnFieldName } from "./graphqlName";

/**
 * Data transformation functions for converting database objects to internal formats
 */

export const buildRelationshipResolver = (
  table: Table,
  foreignKey: Relationships[number],
  db: Database,
  reversed = false,
) => {
  const internalName = genResolverName(
    table.schema,
    table.name,
    table.entityType,
    db.fieldNaming,
    db.name,
  );

  const multipleRelationshipsWithTheSameTable =
    table.foreignKeys.filter((fk) => fk.name === foreignKey.name && fk.schema === foreignKey.schema)
      .length > 1;

  const hasRelationshipsWithItself =
    table.schema === foreignKey.schema && table.name === foreignKey.name;

  let suffix = "";

  if (multipleRelationshipsWithTheSameTable && hasRelationshipsWithItself) {
    // Multiple self-referential FKs: use column names + direction to distinguish
    const columnSuffix = foreignKey.columns.map((c) => c.source).join("_");
    suffix = reversed ? `${columnSuffix}_list` : columnSuffix;
  } else if (multipleRelationshipsWithTheSameTable) {
    suffix = foreignKey.columns.map((c) => c.source).join("_");
  } else if (hasRelationshipsWithItself) {
    // Single self-referential FK: use ref/list pattern
    suffix = reversed ? "list" : "ref";
  }

  return {
    ...foreignKey,
    internalName,
    fromInternalName: genResolverName(
      table.schema,
      table.name,
      table.entityType,
      db.fieldNaming,
      db.name,
    ),
    toInternalName: genResolverName(
      foreignKey.schema,
      foreignKey.name,
      table.entityType,
      db.fieldNaming,
      db.name,
    ),
    fromResolverName: genResolverName(
      table.schema,
      table.name,
      table.entityType,
      db.fieldNaming,
      db.name,
      suffix,
    ),
    toResolverName: genResolverName(
      foreignKey.schema,
      foreignKey.name,
      table.entityType,
      db.fieldNaming,
      db.name,
      suffix,
    ),
  };
};

export const buildTableResolver = (tables: Tables, table: Table, db: Database) => {
  const internalName = genResolverName(
    table.schema,
    table.name,
    table.entityType,
    db.fieldNaming,
    db.name,
  );

  const relationships = table.foreignKeys.map((fk) => buildRelationshipResolver(table, fk, db));

  const relationshipsReversed = tables.reduce<RelationshipResolver[]>((acc, t) => {
    const reversed = t.foreignKeys.filter(
      (f) => f.schema === table.schema && f.name === table.name,
    );

    if (reversed.length) {
      acc.push(...reversed.map((fk) => buildRelationshipResolver(t, fk, db, true)));
    }

    return acc;
  }, []);

  return {
    ...table,
    db,
    dottedQuotedName: qualifiedNameFp(db.type)(table),
    internalName,
    resolverName: internalName,
    relationships,
    relationshipsReversed,
  };
};

/**
 * Gives a relation field a name of its own when its first one is taken. GraphQL refuses a type
 * that defines a field twice, as a column and a relation can, or the two directions between
 * tables that reference each other. A field named after a table it does not lead to would
 * serve the wrong table's rows.
 */
export const nameRelationsApart = (tables: TableResolver[]): TableResolver[] => {
  const tableNames = new Set(tables.map((table) => table.resolverName));

  const apart = (name: string, suffix: string, leadsTo: string, siblings: Set<string>): string =>
    siblings.has(name) || (name !== leadsTo && tableNames.has(name))
      ? apart(`${name}_${suffix}`, suffix, leadsTo, siblings)
      : name;

  return tables.map((table) => {
    const columns = table.columns.map(columnFieldName);
    const besideForward = new Set([
      ...columns,
      ...table.relationshipsReversed.map((fk) => fk.fromResolverName),
    ]);
    const besideReversed = new Set([
      ...columns,
      ...table.relationships.map((fk) => fk.toResolverName),
    ]);

    return {
      ...table,
      relationships: table.relationships.map((fk) => ({
        ...fk,
        toResolverName: apart(fk.toResolverName, "ref", fk.toInternalName, besideForward),
      })),
      relationshipsReversed: table.relationshipsReversed.map((fk) => ({
        ...fk,
        fromResolverName: apart(fk.fromResolverName, "list", fk.fromInternalName, besideReversed),
      })),
    };
  });
};

/** Each relation field of a table, in either direction, with the name of the table it leads to. */
export const relationFieldsOf = (
  table: Pick<TableResolver, "relationships" | "relationshipsReversed">,
): [field: string, leadsTo: string][] => [
  ...table.relationships.map((fk): [string, string] => [fk.toResolverName, fk.toInternalName]),
  ...table.relationshipsReversed.map((fk): [string, string] => [
    fk.fromResolverName,
    fk.fromInternalName,
  ]),
];

/**
 * The key of a procedure's settings under `schema.storedProcedures`: `{schema}_{name}`,
 * like a table's under `schema.database`, whatever the database's `fieldNaming`. The
 * overloads of a name share it.
 */
export const storedProcedureKey = (sp: { schema: string; name: string }) =>
  genResolverName(sp.schema, sp.name, "sp");

export const buildProcedureResolver = (
  sp: StoredProcedure,
  db: Database,
  config: Record<string, z.output<typeof StoredProcedureConfigZod>>,
) => {
  const internalName = genResolverName(sp.schema, sp.name, "sp", db.fieldNaming, db.name);
  const dottedName = `${sp.schema}.${sp.name}`;

  const resolverName = !db.fieldNaming
    ? internalName
    : genResolverName(sp.schema, sp.name, "sp", db.fieldNaming, db.name);

  const settingsKey = storedProcedureKey(sp).toLowerCase();
  const settings = Object.entries(config).find(([key]) => key.toLowerCase() === settingsKey)?.[1];

  return {
    ...sp,
    db,
    internalName,
    resolverName,
    dottedName,
    dottedQuotedName: qualifiedNameFp(db.type)(sp),
    transactional: settings?.transaction ?? true,
    timeoutMs: settings?.timeout,
  };
};
