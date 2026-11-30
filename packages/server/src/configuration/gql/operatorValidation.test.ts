process.env.ADMIN_SECRET ??= "test-admin";
process.env.JWT_SECRET ??= "test-jwt";

import { describe, expect, it } from "bun:test";
import { buildSchema } from "graphql";

const { getSchema } = await import("../getSchemas");
const { StoreMSSQL } = await import("../../__test/dataset/store");
const { transformRemoteSchema } = await import("../../remoteSchemas/transform");

/** An operator document's validation, over a role's own schema. */

const remote = transformRemoteSchema(
  buildSchema(
    "type Repo { issues(label: String): [String] } type Query { repo(name: String): Repo }",
  ),
  { name: "gh", url: "http://127.0.0.1:1/graphql" },
);

const { gql } = getSchema({
  tables: StoreMSSQL.tables,
  storedProcedures: [],
  queues: [],
  operations: {},
  remoteSchemas: [remote],
  remoteREST: [],
}).handlers;

const operator = { enforceDepthLimit: false, enforceCostLimit: false, operator: true };
const messagesOf = (query: string, options = operator) =>
  gql.hasErrors(query, options).validationErrors.map((error) => error.message);

describe("an operator document's validation", () => {
  it("refuses a $session literal in a remote-schema field's argument, at its root and below", () => {
    expect(messagesOf('query { gh_repo(name: "$session.sub") { issues } }')).toEqual([
      "$session.sub is read in an argument of the remote-schema field gh_repo(name:): a claim is read only in a scalar field argument",
    ]);
    expect(messagesOf('query { gh_repo { issues(label: "$session.sub") } }')).toEqual([
      "$session.sub is read in an argument of the remote-schema field issues(label:): a claim is read only in a scalar field argument",
    ]);
  });

  // The verdicts differ for one text, so neither is served to the other.
  it("passes an Int claim that a caller's document is refused, whichever runs first", () => {
    const query =
      'query { dbo_addresses(where: { address_id: { eq: "$session.claims.id" } }) { address_id } }';

    expect(messagesOf(query)).toEqual([]);
    expect(gql.hasErrors(query).hasErrors).toBe(true);
    expect(messagesOf(query)).toEqual([]);
  });

  // caller.gqlQuery validates on every call: the verdict is kept per text.
  it("keeps an operator document's verdict for its next validation", () => {
    const query =
      'query { dbo_addresses(where: { city: { eq: "$session.claims.city" } }) { address_id } }';
    const first = gql.hasErrors(query, operator).validationErrors;

    expect(gql.hasErrors(query, operator).validationErrors).toBe(first);
  });
});
