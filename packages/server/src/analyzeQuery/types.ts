import type { DocumentNode, FieldNode, GraphQLSchema, VariableDefinitionNode } from "graphql";
import type { MergedEntities } from "../configuration/getSchemas/mergeEntities";
import type { EntitySource } from "../types/resolver";

export type EntitiesWithSchema = MergedEntities & { schema: GraphQLSchema };

export interface AnalysisResult {
  operations: OperationAnalysis[];
  fragments: FragmentAnalysis[];
}

export interface OperationAnalysis {
  name: string | null;
  operation: "query" | "mutation" | "subscription";
  variables?: VariableDefinition[];
  /** As the document declares them: graphql-js coerces the request's values against these. */
  variableDefinitions?: readonly VariableDefinitionNode[];
  fields: SelectionAnalysis[];
  /**
   * The operation narrowed to its root `__schema`, `__type` and `__typename`,
   * which graphql-js answers from the role's schema. Absent when it selects none.
   */
  meta?: DocumentNode;
}

export interface FragmentAnalysis {
  name: string;
  typeCondition: string;
  fields: SelectionAnalysis[];
}

export interface SelectionAnalysis {
  name: string;
  alias?: string;
  /** Set on a `__typename` only: the name of the object type it is selected on. */
  typeName?: string;
  /** The source of this field (table, queue, auth, operation, etc.) */
  source?: EntitySource;
  // oxlint-disable-next-line typescript/no-explicit-any
  arguments?: { [key: string]: any };
  /**
   * The role's filters, by query name, as the request bound them: the one on this
   * field's table, and the one on each table its `where` reaches through a
   * relationship. `arguments` holds the caller's alone.
   */
  roleFilters?: Record<string, object>;
  selections?: SelectionAnalysis[];
  isArray?: boolean;
  directives?: DirectiveAnalysis[];
  isRequired?: boolean;
  /**
   * Set on every `Mutation` root field and on `ask`: graphql-js reads their
   * arguments from it. Never on a nested field: the subscription strategies
   * stringify selections, and a node is circular.
   */
  node?: FieldNode;
}

export interface DirectiveAnalysis {
  name: string;
  arguments?: { [key: string]: unknown };
}

export interface VariableDefinition {
  name: string;
  type: string;
  required: boolean;
  defaultValue?: unknown;
  /**
   * SQL Server only: the types of the columns a filter compares the value with,
   * where the server converts a value to one (`settleFilterValues`).
   */
  comparedWith?: string[];
}

/**
 * The result of resolving variables for an operation.
 * This is an immutable snapshot — the original OperationAnalysis is never mutated.
 */
export interface ResolvedOperation {
  /** Fields with all $varName references and $session.* placeholders resolved */
  fields: SelectionAnalysis[];
  /** Rebuilt variable definitions (object vars replaced with static_N entries) */
  variables: VariableDefinition[];
  /** Flat map of all variable values: defaults → runtime → generated static values */
  allVariables: Record<string, unknown>;
}
