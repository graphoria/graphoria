import { z } from "zod";

import type { OpenAPIV3_1 } from "openapi-types";

import { convertFromZod } from "./openApiErrors";

type Schema = OpenAPIV3_1.NonArraySchemaObject & { $ref?: string };

const COMPONENT_REF = "#/components/schemas/";

const mapRefs = (value: unknown, mapRef: (ref: string) => string): unknown => {
  if (Array.isArray(value)) return value.map((item) => mapRefs(item, mapRef));
  if (typeof value !== "object" || value === null) return value;

  return Object.fromEntries(
    Object.entries(value).map(([key, child]) => [
      key,
      key === "$ref" && typeof child === "string" ? mapRef(child) : mapRefs(child, mapRef),
    ]),
  );
};

/**
 * Converts Zod schemas for a document that holds `components` as its schemas.
 *
 * Zod defines a schema with an id, or a recursive one, under `$defs` and refers to it from there.
 * Inside a document that reference starts from the document's root, so each definition becomes a
 * component instead: under its id, or under a name made from `owner` when it has none.
 */
export const createSchemaConverter = (components: Record<string, OpenAPIV3_1.SchemaObject>) => {
  const sources = new Map<string, string>();

  const convert = (type: z.ZodType | undefined, owner: string): Schema => {
    if (!type) return convertFromZod();

    // Wrapped, so that a recursive schema refers to a definition and never to the root, `#`.
    const { properties, $defs = {} } = convertFromZod(z.object({ type })) as {
      properties: { type: Schema };
      $defs?: Record<string, unknown>;
    };
    const definitions = new Map(
      Object.entries($defs).map(([id, schema]) => [
        `#/$defs/${id.replaceAll("~", "~0").replaceAll("/", "~1")}`,
        { id, schema },
      ]),
    );

    // A definition and everything it reaches: where two have the same source, they are one schema.
    const sourceOf = (ref: string) => {
      const reached = new Set([ref]);
      for (const each of reached) {
        mapRefs(definitions.get(each)?.schema, (inner) => {
          reached.add(inner);
          return inner;
        });
      }
      return JSON.stringify([...reached].map((each) => [each, definitions.get(each)?.schema]));
    };

    const nameOf = (ref: string, id: string) => {
      if (!/^__schema\d+$/.test(id)) return id.replace(/[^\w.-]/g, "_");
      return properties.type.$ref === ref ? owner : `${owner}_${id.slice(2)}`;
    };

    const names = new Map<string, string>();
    const toComponent = (ref: string): string => {
      const definition = definitions.get(ref);
      if (!definition) return ref;

      let name = names.get(ref);
      if (name === undefined) {
        const source = sourceOf(ref);
        const base = nameOf(ref, definition.id);
        name = base;
        for (let n = 2; Object.hasOwn(components, name) && sources.get(name) !== source; n++) {
          name = `${base}_${n}`;
        }
        names.set(ref, name);

        if (!Object.hasOwn(components, name)) {
          sources.set(name, source);
          components[name] = {}; // Taken before the walk: a recursive schema reaches itself.
          components[name] = mapRefs(definition.schema, toComponent) as OpenAPIV3_1.SchemaObject;
        }
      }
      return `${COMPONENT_REF}${name}`;
    };

    return mapRefs(properties.type, toComponent) as Schema;
  };

  /** The schema itself, when `schema` only refers to a component. */
  const resolve = (schema: Schema): Schema =>
    schema.$ref?.startsWith(COMPONENT_REF)
      ? resolve(components[schema.$ref.slice(COMPONENT_REF.length)] as Schema)
      : schema;

  /** Whether `schema` refuses `{}`, which the server reads an absent body as. */
  const refusesEmpty = (schema: Schema): boolean => {
    const { type, required, anyOf, oneOf, allOf } = resolve(schema);
    const options = (anyOf ?? oneOf) as Schema[] | undefined;

    return (
      (type !== undefined && type !== "object") ||
      Boolean(required?.length) ||
      Boolean(options?.every(refusesEmpty)) ||
      Boolean((allOf as Schema[] | undefined)?.some(refusesEmpty))
    );
  };

  return { convert, resolve, refusesEmpty };
};
