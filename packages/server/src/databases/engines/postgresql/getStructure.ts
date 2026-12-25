import type { Database } from "../../../types/configuration";

import { DatabaseStructureZod } from "../../../types/zod/db";
import { executeQueryJSONSingle } from "./connection";

export const getDatabaseStructure = async (db: Database) => {
  const res = await executeQueryJSONSingle(
    `
    WITH tables_data AS (
      SELECT json_agg(
        json_build_object(
          'schema', t.table_schema,
          'name', t.table_name,
          'entityType', CASE WHEN t.table_type = 'BASE TABLE' THEN 'table' ELSE 'view' END,
          'tableDescription', t.table_description,
          'columns', COALESCE(col.columns, '[]'::json),
          'foreignKeys', COALESCE(fk.fk_agg, '[]'::json)
        )
        ORDER BY t.table_schema, t.table_name
      ) AS tables
      FROM (
        SELECT
          ist.table_schema,
          ist.table_name,
          ist.table_type,
          c.oid,
          obj_description(c.oid, 'pg_class') AS table_description
        FROM information_schema.tables ist
        JOIN pg_namespace n ON n.nspname = ist.table_schema
        JOIN pg_class c ON c.relnamespace = n.oid AND c.relname = ist.table_name
        WHERE ist.table_type IN ('BASE TABLE', 'VIEW')
          AND ist.table_schema NOT IN ('pg_catalog', 'information_schema')
      ) t
      LEFT JOIN LATERAL (
        SELECT json_agg(
          json_build_object(
            'name', isc.column_name,
            'dataType', isc.data_type,
            'isNullable', isc.is_nullable = 'YES',
            'collation', isc.collation_name,
            'description', col_desc.description
          )
        ) AS columns
        FROM information_schema.columns isc
        LEFT JOIN LATERAL (
          SELECT col_description(c.oid, a.attnum) AS description
          FROM pg_class c
          JOIN pg_namespace n ON n.oid = c.relnamespace
          JOIN pg_attribute a ON a.attrelid = c.oid
          WHERE n.nspname = isc.table_schema
            AND c.relname = isc.table_name
            AND a.attname = isc.column_name
            AND a.attnum > 0
        ) col_desc ON true
        WHERE isc.table_schema = t.table_schema
          AND isc.table_name = t.table_name
      ) col ON true
      LEFT JOIN LATERAL (
        -- Not from information_schema, which hides a key from a user that does not own the table it leads to.
        SELECT json_agg(
          json_build_object(
            'schema', referenced_schema.nspname,
            'name', referenced.relname,
            'columns', pairs.columns_arr
          )
          ORDER BY con.conname
        ) AS fk_agg
        FROM pg_constraint con
        JOIN pg_class referenced ON referenced.oid = con.confrelid
        JOIN pg_namespace referenced_schema ON referenced_schema.oid = referenced.relnamespace
        CROSS JOIN LATERAL (
          SELECT json_agg(
            json_build_object('source', source.attname, 'target', target.attname)
            ORDER BY pair.position
          ) AS columns_arr
          FROM unnest(con.conkey, con.confkey) WITH ORDINALITY AS pair(source, target, position)
          JOIN pg_attribute source ON source.attrelid = con.conrelid AND source.attnum = pair.source
          JOIN pg_attribute target ON target.attrelid = con.confrelid AND target.attnum = pair.target
        ) pairs
        WHERE con.contype = 'f' AND con.conrelid = t.oid
      ) fk ON true
    ),
    stored_procedures_data AS (
      SELECT COALESCE(
        json_agg(
          json_build_object(
            'schema', n.nspname,
            'name', p.proname,
            'signature', pg_get_function_identity_arguments(p.oid),
            'type', CASE p.prokind 
                      WHEN 'f' THEN 'function'
                      WHEN 'p' THEN 'procedure'
                      WHEN 'a' THEN 'aggregate'
                      WHEN 'w' THEN 'window'
                      ELSE 'unknown'
                    END,
            'parameters', COALESCE(params.param_array, '[]'::json)
          )
        ),
        '[]'::json
      ) AS stored_procedures
      FROM pg_proc p
      JOIN pg_namespace n ON p.pronamespace = n.oid
      LEFT JOIN LATERAL (
        SELECT json_agg(
          json_build_object(
            'name', COALESCE(param.parameter_name, 'arg' || param.idx::text),
            'dataType', param.data_type,
            'maxLength', 0,
            'precision', 0,
            'scale', 0,
            -- An OUT argument holds a place in a procedure's CALL, and none in a function's call.
            'ordinalPosition', CASE p.prokind WHEN 'p' THEN param.arg_position ELSE param.idx END
          )
          ORDER BY param.idx
        ) AS param_array
        FROM (
          SELECT
            row_number() OVER (ORDER BY args.arg_position) AS idx,
            args.arg_position,
            args.arg_name AS parameter_name,
            -- PostgreSQL's bit is a bit string, not a boolean: typed text, it takes '1'.
            CASE WHEN args.arg_type = 'bit'::regtype::oid THEN 'text'
                 ELSE format_type(args.arg_type, NULL) END AS data_type
          FROM unnest(
            COALESCE(p.proallargtypes, p.proargtypes::oid[]),
            p.proargmodes,
            p.proargnames
          ) WITH ORDINALITY AS args(arg_type, arg_mode, arg_name, arg_position)
          -- Input arguments only: OUT and TABLE columns are the routine's result.
          WHERE COALESCE(args.arg_mode, 'i') IN ('i', 'b', 'v')
        ) param
      ) params ON true
      WHERE p.prokind IN ('f', 'p')
        AND n.nspname NOT IN ('pg_catalog', 'information_schema')
    )
    SELECT json_build_object(
      'tables', COALESCE((SELECT tables FROM tables_data), '[]'::json),
      'storedProcedures', COALESCE((SELECT stored_procedures FROM stored_procedures_data), '[]'::json)
    ) as json_result;
    `,
    db,
  );

  return DatabaseStructureZod.parse(res);
};
