import { GraphQLError, getNamedType, isLeafType } from "graphql";

import type { ASTVisitor, ValidationContext } from "graphql";
import type { MergedEntities } from "../configuration/getSchemas/mergeEntities";

import { isDirectiveName } from "../databases/directives";

// The types a table's `_aggregate` field answers, each named after the table.
const AGGREGATE_TYPE_RE = /(?:GroupBy|Min|Max|Sum|Avg)$/;

/**
 * Refuses a transform directive where no SQL value is there to transform. It runs
 * on a table's columns, a groupBy key and the items included, and on aggregate
 * values: on any other field it would be dropped without a word.
 */
export const transformDirectivesRule =
  ({ queriesMap }: Pick<MergedEntities, "queriesMap">) =>
  (context: ValidationContext): ASTVisitor => ({
    Field(node) {
      const transforms = node.directives?.filter(({ name }) => isDirectiveName(name.value));
      if (!transforms?.length) return;

      const parentType = context.getParentType();
      // An unknown field is another rule's to report.
      if (!parentType || !context.getFieldDef()) return;

      const isSqlType =
        Object.hasOwn(queriesMap, parentType.name) ||
        Object.hasOwn(queriesMap, parentType.name.replace(AGGREGATE_TYPE_RE, ""));
      const name = node.name.value;

      if (isSqlType && name !== "__typename" && isLeafType(getNamedType(context.getType()))) return;

      for (const directive of transforms) {
        context.reportError(
          new GraphQLError(
            `Directive "@${directive.name.value}" cannot be used on "${name}": it transforms a table column or an aggregate value.`,
            { nodes: [directive] },
          ),
        );
      }
    },
  });
