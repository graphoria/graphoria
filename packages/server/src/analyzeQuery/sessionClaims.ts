import {
  BREAK,
  getNamedType,
  GraphQLError,
  isEnumType,
  isScalarType,
  Kind,
  parse,
  validateInputLiteral,
  visit,
} from "graphql";
import { LRUCache } from "lru-cache";

import type {
  ASTVisitor,
  ConstValueNode,
  FieldNode,
  GraphQLInputType,
  ValidationContext,
  ValueNode,
} from "graphql";
import type { SessionContext } from "../utils/sessionVariables";

import { resolveDotPath } from "../utils/sessionVariables";

/**
 * `"$session.<path>"` in an operator document (an operation's `query`, a cron
 * job's, a `gqlQuery` document) reads `<path>` from the session the document
 * runs with, as a role filter does. A caller's document keeps it as text.
 */

const PREFIX = "$session.";

export const isSessionLiteral = (value: unknown): value is string =>
  typeof value === "string" && value.startsWith(PREFIX);

/** The claim a literal names. Fails without a session, or without that claim. */
export const claimOf = (literal: string, session: SessionContext | undefined): unknown => {
  const claim = session ? resolveDotPath(session, literal.slice(PREFIX.length)) : undefined;
  if (claim === undefined) throw new Error(`Session variable ${literal} not found`);
  return claim;
};

// Where validateInputLiteral reports each "$session." string of a literal.
const claimPaths = (
  node: ValueNode,
  path: readonly (string | number)[] = [],
  paths = new Set<string>(),
): Set<string> => {
  if (node.kind === Kind.STRING && isSessionLiteral(node.value)) paths.add(JSON.stringify(path));
  if (node.kind === Kind.LIST) {
    node.values.forEach((item, index) => claimPaths(item, [...path, index], paths));
  }
  if (node.kind === Kind.OBJECT) {
    for (const field of node.fields) claimPaths(field.value, [...path, field.name.value], paths);
  }
  return paths;
};

/**
 * ValuesOfCorrectTypeRule for an operator document, but for what it reports at a
 * "$session." string: the claim is bound by its own type at request, and
 * sessionClaimPositionsRule refuses the positions where none can be.
 */
export const operatorValuesRule = (context: ValidationContext): ASTVisitor => {
  const check = (node: ValueNode, type: GraphQLInputType | null | undefined) => {
    if (type) {
      const claims = claimPaths(node);
      validateInputLiteral(
        node,
        type,
        (error, path) => {
          if (!claims.has(JSON.stringify(path))) context.reportError(error);
        },
        undefined,
        undefined,
        context.hideSuggestions,
      );
    }
    return false;
  };

  return {
    NullValue: (node) => check(node, context.getInputType()),
    ListValue: (node) => check(node, context.getParentInputType()),
    ObjectValue: (node) => check(node, context.getInputType()),
    EnumValue: (node) => check(node, context.getInputType()),
    IntValue: (node) => check(node, context.getInputType()),
    FloatValue: (node) => check(node, context.getInputType()),
    StringValue: (node) => check(node, context.getInputType()),
    BooleanValue: (node) => check(node, context.getInputType()),
  };
};

const refusedPosition = (
  context: ValidationContext,
  isRemoteField: (parentType: string, field: string) => boolean,
  inDefaultValue: boolean,
): string | undefined => {
  const directive = context.getDirective();
  if (directive) return `an argument of @${directive.name}`;
  if (inDefaultValue) return "a variable's default value";

  const argument = context.getArgument();
  const field = context.getFieldDef();
  const parent = context.getParentType();
  // An unknown field or argument: the rule that knows it reports it.
  if (!argument || !field || !parent) return undefined;

  const at = `${field.name}(${argument.name}:)`;
  if (isRemoteField(parent.name, field.name)) return `an argument of the remote-schema field ${at}`;

  const type = getNamedType(context.getInputType());
  if (type && isEnumType(type)) return `an enum position of ${at}`;
  if (type && !isScalarType(type)) return `an input object position of ${at}`;
  return undefined;
};

/**
 * Refuses a "$session." string where no claim can be read: a directive's
 * argument, a variable's default value, a remote-schema field's argument (sent
 * upstream as text), and an enum or input object position (an `orderBy`
 * direction is pasted into the SQL text, never bound).
 */
export const sessionClaimPositionsRule =
  (isRemoteField: (parentType: string, field: string) => boolean) =>
  (context: ValidationContext): ASTVisitor => {
    let inDefaultValue = false;

    return {
      VariableDefinition: {
        enter: () => {
          inDefaultValue = true;
        },
        leave: () => {
          inDefaultValue = false;
        },
      },
      StringValue(node) {
        if (!isSessionLiteral(node.value)) return;

        const position = refusedPosition(context, isRemoteField, inDefaultValue);
        if (position) {
          context.reportError(
            new GraphQLError(
              `${node.value} is read in ${position}: a claim is read only in a scalar field argument`,
              { nodes: [node] },
            ),
          );
        }
      },
    };
  };

const scans = new LRUCache<string, { literal: string | undefined }>({ max: 1000 });

/**
 * The first "$session." string anywhere in a document, once per text. For the
 * documents that always run without a session: a cron job's, and those of the
 * `gqlQuery` handed to handlers, `init` and `onTick`. A document that does not
 * parse holds none: `gqlQuery` rejects with its syntax error, and a cron job's
 * `query` fails the boot.
 */
export const sessionLiteralOf = (query: string): string | undefined => {
  const cached = scans.get(query);
  if (cached) return cached.literal;

  let literal: string | undefined;
  try {
    visit(parse(query), {
      StringValue(node) {
        if (!isSessionLiteral(node.value)) return undefined;
        literal = node.value;
        return BREAK;
      },
    });
  } catch {
    literal = undefined;
  }
  scans.set(query, { literal });
  return literal;
};

// A claim as a literal, for graphql-js to coerce by the argument's type.
const literalOf = (value: unknown): ConstValueNode => {
  if (value === null) return { kind: Kind.NULL };
  if (Array.isArray(value)) return { kind: Kind.LIST, values: value.map(literalOf) };
  if (typeof value === "boolean") return { kind: Kind.BOOLEAN, value };
  if (typeof value === "number") {
    return { kind: Number.isInteger(value) ? Kind.INT : Kind.FLOAT, value: String(value) };
  }
  if (typeof value === "object") {
    return {
      kind: Kind.OBJECT,
      fields: Object.entries(value as Record<string, unknown>).map(([name, field]) => ({
        kind: Kind.OBJECT_FIELD,
        name: { kind: Kind.NAME, value: name },
        value: literalOf(field),
      })),
    };
  }
  return { kind: Kind.STRING, value: String(value) };
};

/**
 * A root field's node with each claim its arguments name in place of the
 * literal. A copy: the node belongs to the cached analysis, which every request
 * of the document shares. Replaced on leave, as graphql-js does not visit a node
 * returned there: a claim's value is data, and a string inside it is no claim.
 */
export const withClaims = (node: FieldNode, session: SessionContext | undefined): FieldNode => ({
  ...node,
  arguments: node.arguments?.map((argument) =>
    visit(argument, {
      StringValue: {
        leave: (value) =>
          isSessionLiteral(value.value) ? literalOf(claimOf(value.value, session)) : undefined,
      },
    }),
  ),
});
