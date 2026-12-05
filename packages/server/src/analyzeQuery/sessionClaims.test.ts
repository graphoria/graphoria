import { describe, expect, it } from "bun:test";
import {
  buildSchema,
  Kind,
  parse,
  specifiedRules,
  validate,
  ValuesOfCorrectTypeRule,
} from "graphql";

import type {
  ConstObjectFieldNode,
  ConstValueNode,
  FieldNode,
  OperationDefinitionNode,
  ValidationRule,
} from "graphql";

import {
  claimOf,
  operatorValuesRule,
  sessionClaimPositionsRule,
  sessionLiteralOf,
  withClaims,
} from "./sessionClaims";

const schema = buildSchema(`
  enum OrderBy { ASC DESC }
  input IntCondition { eq: Int, in: [Int] }
  input StringCondition { eq: String }
  input ItemsWhere { org_id: IntCondition, owner: StringCondition }
  input ItemsOrder { name: OrderBy }
  directive @flag(on: Boolean) on FIELD
  type Item { id: Int }
  type Remote { field(arg: String): String }
  type Query {
    items(where: ItemsWhere, orderBy: [ItemsOrder], limit: Int): [Item]
    remote_thing(arg: String): Remote
  }
`);

const isRemoteField = (parentType: string, field: string) =>
  parentType === "Remote" || (parentType === "Query" && field === "remote_thing");

const operatorRules = [
  ...specifiedRules.map((rule) => (rule === ValuesOfCorrectTypeRule ? operatorValuesRule : rule)),
  sessionClaimPositionsRule(isRemoteField),
];

const messagesOf = (query: string, rules: readonly ValidationRule[] = operatorRules) =>
  validate(schema, parse(query), rules).map((error) => error.message);

const refused = (literal: string, position: string) =>
  `${literal} is read in ${position}: a claim is read only in a scalar field argument`;

describe("an operator document's $session literals", () => {
  it("validate in a scalar position of a field's argument, whatever the scalar", () => {
    expect(
      messagesOf(`query {
        items(
          where: { org_id: { eq: "$session.claims.org_id" }, owner: { eq: "$session.sub" } }
          limit: "$session.claims.page"
        ) { id }
      }`),
    ).toEqual([]);
  });

  it("validate in a list position and as a list's element", () => {
    expect(
      messagesOf(`query {
        a: items(where: { org_id: { in: "$session.claims.orgs" } }) { id }
        b: items(where: { org_id: { in: ["$session.claims.org_id", 2] } }) { id }
      }`),
    ).toEqual([]);
  });

  it("stay text that an Int position refuses in a caller's document", () => {
    expect(
      messagesOf('query { items(limit: "$session.claims.page") { id } }', specifiedRules),
    ).toEqual(['Int cannot represent non-integer value: "$session.claims.page"']);
  });

  it("leave every other value error reported", () => {
    expect(messagesOf('query { items(where: { org_id: { eq: "two" } }) { id } }')).toEqual([
      'Int cannot represent non-integer value: "two"',
    ]);
  });

  it.each([
    [
      'items(orderBy: [{ name: "$session.claims.dir" }]) { id }',
      "an enum position of items(orderBy:)",
    ],
    [
      'items(where: { org_id: "$session.claims.cond" }) { id }',
      "an input object position of items(where:)",
    ],
    ['items @flag(on: "$session.claims.on") { id }', "an argument of @flag"],
    [
      'remote_thing(arg: "$session.claims.on") { field }',
      "an argument of the remote-schema field remote_thing(arg:)",
    ],
    [
      'remote_thing { field(arg: "$session.claims.on") }',
      "an argument of the remote-schema field field(arg:)",
    ],
  ])("are refused where no claim is read: %s", (selection, position) => {
    const literal = selection.match(/"(\$session\.[^"]+)"/)![1]!;

    expect(messagesOf(`query { ${selection} }`)).toEqual([refused(literal, position)]);
  });

  it("leave an unknown field or argument to the rule that knows it", () => {
    expect(messagesOf('query { nope(arg: "$session.sub") { id } }')).toEqual([
      'Cannot query field "nope" on type "Query".',
    ]);
    expect(messagesOf('query { items(nope: "$session.sub") { id } }')).toEqual([
      'Unknown argument "nope" on field "Query.items".',
    ]);
  });

  it("are refused as a variable's default value", () => {
    expect(messagesOf('query ($n: Int = "$session.claims.n") { items(limit: $n) { id } }')).toEqual(
      [refused("$session.claims.n", "a variable's default value")],
    );
  });
});

describe("sessionLiteralOf", () => {
  it("finds the first $session literal anywhere in a document", () => {
    expect(
      sessionLiteralOf(
        'query { items(where: { owner: { eq: "$session.sub" } }) @flag(on: "x") { id } }',
      ),
    ).toBe("$session.sub");
    expect(sessionLiteralOf('query { items @flag(on: "$session.claims.on") { id } }')).toBe(
      "$session.claims.on",
    );
  });

  it("finds none in a document without one, or one that does not parse", () => {
    expect(
      sessionLiteralOf('query { items(where: { org_id: { eq: "2" } }) { id } }'),
    ).toBeUndefined();
    expect(sessionLiteralOf('query { items(where: { owner: "$session.sub"')).toBeUndefined();
  });
});

describe("withClaims", () => {
  const fieldOf = (query: string) =>
    (parse(query).definitions[0] as OperationDefinitionNode).selectionSet
      .selections[0] as FieldNode;

  it("puts each claim in place of its literal, in a copy of the node", () => {
    const node = fieldOf(
      'mutation { tag(input: { owner: "$session.sub", ids: ["$session.claims.ids"] }) }',
    );
    const session = { sub: "ana", claims: { ids: [1, 2] } };

    const read = withClaims(node, session);

    expect(read.arguments![0]!.value).toEqual({
      kind: Kind.OBJECT,
      loc: expect.anything(),
      fields: [
        expect.objectContaining({ value: { kind: Kind.STRING, value: "ana" } }),
        expect.objectContaining({
          value: expect.objectContaining({
            values: [
              {
                kind: Kind.LIST,
                values: [
                  { kind: Kind.INT, value: "1" },
                  { kind: Kind.INT, value: "2" },
                ],
              },
            ],
          }),
        }),
      ],
    });
    expect(JSON.stringify(node)).toContain("$session.sub");
  });

  it("puts a list claim in place as it is, reading no string inside it", () => {
    const node = fieldOf('mutation { tag(tags: ["$session.claims.team"]) }');
    const session = { sub: "ana", claims: { team: ["$session.sub", "plain"] } };

    expect(withClaims(node, session).arguments![0]!.value).toEqual({
      kind: Kind.LIST,
      loc: expect.anything(),
      values: [
        {
          kind: Kind.LIST,
          values: [
            { kind: Kind.STRING, value: "$session.sub" },
            { kind: Kind.STRING, value: "plain" },
          ],
        },
      ],
    });
  });

  it("puts an object claim in place as it is, reading no string inside it", () => {
    const node = fieldOf('mutation { tag(input: "$session.claims.who") }');
    const session = { sub: "ana", claims: { who: { owner: "$session.sub" } } };

    expect(withClaims(node, session).arguments![0]!.value).toEqual({
      kind: Kind.OBJECT,
      fields: [
        {
          kind: Kind.OBJECT_FIELD,
          name: { kind: Kind.NAME, value: "owner" },
          value: { kind: Kind.STRING, value: "$session.sub" },
        },
      ],
    });
  });

  it("puts a claim that names itself in place once", () => {
    const node = fieldOf('mutation { tag(tags: "$session.claims.tags") }');
    const session = { claims: { tags: ["$session.claims.tags"] } };

    expect(withClaims(node, session).arguments![0]!.value).toEqual({
      kind: Kind.LIST,
      values: [{ kind: Kind.STRING, value: "$session.claims.tags" }],
    });
  });

  it("keeps a string claim that begins with $session. as its text", () => {
    const node = fieldOf('mutation { tag(owner: "$session.claims.alias") }');
    const session = { sub: "ana", claims: { alias: "$session.sub" } };

    expect(withClaims(node, session).arguments![0]!.value).toEqual({
      kind: Kind.STRING,
      value: "$session.sub",
    });
  });

  it("gives each JSON value of a claim its literal", () => {
    const node = fieldOf('mutation { tag(input: "$session.claims.all") }');
    const session = { claims: { all: { n: null, on: true, i: 2, f: 1.5, l: [[3], { s: "x" }] } } };
    const field = (name: string, value: ConstValueNode): ConstObjectFieldNode => ({
      kind: Kind.OBJECT_FIELD,
      name: { kind: Kind.NAME, value: name },
      value,
    });

    expect(withClaims(node, session).arguments![0]!.value).toEqual({
      kind: Kind.OBJECT,
      fields: [
        field("n", { kind: Kind.NULL }),
        field("on", { kind: Kind.BOOLEAN, value: true }),
        field("i", { kind: Kind.INT, value: "2" }),
        field("f", { kind: Kind.FLOAT, value: "1.5" }),
        field("l", {
          kind: Kind.LIST,
          values: [
            { kind: Kind.LIST, values: [{ kind: Kind.INT, value: "3" }] },
            { kind: Kind.OBJECT, fields: [field("s", { kind: Kind.STRING, value: "x" })] },
          ],
        }),
      ],
    });
  });

  it("fails without the claim, naming it", () => {
    const node = fieldOf('mutation { tag(owner: "$session.claims.team") }');

    expect(() => withClaims(node, { sub: "ana" })).toThrow(
      "Session variable $session.claims.team not found",
    );
    expect(() => withClaims(node, undefined)).toThrow(
      "Session variable $session.claims.team not found",
    );
  });
});

describe("claimOf", () => {
  it("reads a claim by its dotted path", () => {
    expect(claimOf("$session.claims.org.id", { claims: { org: { id: 7 } } })).toBe(7);
  });
});
