import type { RemoteRESTConfig } from "../config";
import type { OpenAPIV3_1 } from "openapi-types";
import type { RemoteRESTResolved, RemoteRESTRoute } from "./types";

import { logger } from "../logging";

const HTTP_METHODS = ["get", "post", "put", "delete", "patch", "head", "options"] as const;

/**
 * Resolve the base URL for proxying from config or spec
 */
const resolveBaseUrl = (config: RemoteRESTConfig, spec: OpenAPIV3_1.Document): string => {
  if (config.url) return config.url.replace(/\/$/, "");

  const serverUrl = spec.servers?.[0]?.url;
  if (serverUrl) return serverUrl.replace(/\/$/, "");

  throw new Error(
    `Remote REST "${config.name}" requires a base URL: set "url" in config or ensure the spec has a "servers" entry`,
  );
};

// The upstream spec is not validated: any part of it may be missing or malformed.
const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

// The sections a reference can point into: an operation names its security schemes without one.
const COMPONENT_SECTIONS = [
  "schemas",
  "responses",
  "parameters",
  "examples",
  "requestBodies",
  "headers",
  "links",
  "callbacks",
  "pathItems",
];

const unescapeStep = (step: string) => {
  let decoded = step;
  try {
    decoded = decodeURIComponent(step);
  } catch {
    // Not percent-encoded: a name with a `%` of its own.
  }
  return decoded.replaceAll("~1", "/").replaceAll("~0", "~");
};

/**
 * What a local reference points at in the spec. A bundler's pointer can go through another
 * reference, so this follows them.
 */
const targetOf = (spec: unknown, ref: string, followed = new Set<string>()): unknown => {
  if (followed.has(ref)) return undefined;
  followed.add(ref);

  let node = spec;
  for (const step of ref.split("/").slice(1)) {
    const key = unescapeStep(step);
    if (isObject(node) && !Object.hasOwn(node, key) && typeof node.$ref === "string") {
      node = targetOf(spec, node.$ref, followed);
    }
    if (!isObject(node) || !Object.hasOwn(node, key)) return undefined;
    node = node[key];
  }
  return node;
};

const dropLinkServers = (response: unknown) => {
  if (!isObject(response) || !isObject(response.links)) return;
  for (const link of Object.values(response.links)) {
    if (isObject(link)) delete link.server;
  }
};

/**
 * Copies parts of the upstream spec, with every reference rewritten to the prefixed names. The
 * shared components a copy refers to are copied along, into `components`; the schemas are not,
 * since the caller copies them all. A reference to something the merged document does not hold
 * is left out of the copy and listed in `leftOut`.
 */
const createCopier = (spec: OpenAPIV3_1.Document, prefix: string) => {
  // A prefix can be a longer subpath (`v1/shop`), whose slash would split the reference.
  const componentPrefix = prefix.replace(/[/~%]/g, "_");
  const pathPrefix = `/${prefix}`.replaceAll("~", "~0").replaceAll("/", "~1");
  const components: Record<string, Record<string, unknown>> = {};
  const leftOut = new Set<string>();

  const share = (section: string, name: string) => {
    const shared = (components[section] ??= {});
    const key = `${componentPrefix}_${name}`;
    if (Object.hasOwn(shared, key)) return;

    shared[key] = {}; // Taken before the copy: a callback can reach itself.
    const upstream = spec.components as Record<string, Record<string, unknown>>;
    const component = copy(upstream[section]![name]);
    if (section === "responses") dropLinkServers(component);
    if (section === "links" && isObject(component)) delete component.server;
    shared[key] = component;
  };

  const isCopiedPath = (path: string, key: string | undefined) => {
    if (key === undefined) return true;
    const pathItem: unknown = spec.paths?.[unescapeStep(path)];
    return (
      [...HTTP_METHODS, "parameters"].includes(key) &&
      isObject(pathItem) &&
      Object.hasOwn(pathItem, key)
    );
  };

  const rewrite = (ref: string): string | undefined => {
    // Another document's, or an `$anchor`, which the copy of its schema keeps.
    if (ref !== "#" && !ref.startsWith("#/")) return ref;

    const [, area, first = "", second, ...rest] = ref.split("/");
    if (targetOf(spec, ref)) {
      if (area === "components" && COMPONENT_SECTIONS.includes(first) && second) {
        if (first !== "schemas") share(first, unescapeStep(second));
        return ["#/components", first, `${componentPrefix}_${second}`, ...rest].join("/");
      }
      if (area === "paths" && isCopiedPath(first, second)) {
        return ref.replace("#/paths/", `#/paths/${pathPrefix}`);
      }
    }

    leftOut.add(ref);
    return undefined;
  };

  // A mapping names a schema by reference, or by its bare name, which a prefix changes.
  const copyMapping = (mapping: Record<string, unknown>) => {
    const result: Record<string, unknown> = {};
    for (const [value, schema] of Object.entries(mapping)) {
      const bareName = Object.hasOwn(spec.components?.schemas ?? {}, String(schema));
      const ref = rewrite(bareName ? `#/components/schemas/${schema}` : String(schema));
      if (ref !== undefined) result[value] = ref;
    }
    return result;
  };

  const copy = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(copy);
    if (!isObject(value)) return value;

    const result: Record<string, unknown> = {};
    for (const [key, child] of Object.entries(value)) {
      if ((key === "$ref" || key === "operationRef") && typeof child === "string") {
        const ref = rewrite(child);
        if (ref !== undefined) result[key] = ref;
      } else if (key === "discriminator" && isObject(child) && isObject(child.mapping)) {
        result[key] = { ...child, mapping: copyMapping(child.mapping) };
      } else {
        result[key] = copy(child);
      }
    }
    return result;
  };

  return { copy, componentPrefix, components, leftOut };
};

/**
 * Transform a parsed OpenAPI spec into a RemoteRESTResolved with prefixed paths and components
 */
export const transformRemoteREST = (
  spec: OpenAPIV3_1.Document,
  config: RemoteRESTConfig,
): RemoteRESTResolved => {
  const prefix = config.prefix ?? config.name;
  const baseUrl = resolveBaseUrl(config, spec);
  const { copy, componentPrefix, components, leftOut } = createCopier(spec, prefix);

  const routes: RemoteRESTRoute[] = [];
  const openApiPaths: Record<string, OpenAPIV3_1.PathItemObject> = {};
  const openApiSchemas: Record<string, OpenAPIV3_1.SchemaObject> = {};

  // Extract and prefix paths
  if (spec.paths) {
    for (const [path, pathItem] of Object.entries(spec.paths)) {
      if (!pathItem) continue;

      const prefixedPath = `/${prefix}${path}`;
      const prefixedPathItem: OpenAPIV3_1.PathItemObject = {};

      for (const method of HTTP_METHODS) {
        const operation = (pathItem as Record<string, unknown>)[method] as
          | OpenAPIV3_1.OperationObject
          | undefined;
        if (!operation) continue;

        routes.push({
          method,
          originalPath: path,
          prefixedPath,
          operationId: operation.operationId,
          description: operation.summary ?? operation.description,
          tags: operation.tags,
        });

        // Prefix $refs in the operation and add remote API tag
        const prefixedOperation = copy(operation) as OpenAPIV3_1.OperationObject;
        prefixedOperation.tags = [prefix];
        // Clients call the proxy, never the upstream: its own addresses stay out.
        delete prefixedOperation.servers;
        Object.values<unknown>(prefixedOperation.responses ?? {}).forEach(dropLinkServers);

        (prefixedPathItem as Record<string, unknown>)[method] = prefixedOperation;
      }

      // Copy shared parameters (path-level) if they exist
      if (pathItem.parameters) {
        prefixedPathItem.parameters = copy(pathItem.parameters) as OpenAPIV3_1.ParameterObject[];
      }

      openApiPaths[prefixedPath] = prefixedPathItem;
    }
  }

  // Extract and prefix component schemas
  if (spec.components?.schemas) {
    for (const [name, schema] of Object.entries(spec.components.schemas)) {
      if (!schema) continue;
      openApiSchemas[`${componentPrefix}_${name}`] = copy(schema) as OpenAPIV3_1.SchemaObject;
    }
  }

  if (leftOut.size > 0) {
    logger("remote-rest").warn(
      { api: config.name, refs: [...leftOut] },
      "left out references with no target in the merged OpenAPI document",
    );
  }

  return {
    config,
    prefix,
    baseUrl,
    routes,
    openApiPaths,
    openApiSchemas,
    openApiComponents: components,
  };
};
