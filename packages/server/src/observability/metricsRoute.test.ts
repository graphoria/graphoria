import { describe, expect, it } from "bun:test";

import type { CapabilityGrant } from "../authentication/capabilities";

import { createMetricsRoute } from "./metricsRoute";

const request = (secret?: string) =>
  new Request("http://localhost/metrics", {
    headers: secret ? { "x-admin-secret": secret } : {},
  });

const routeFor = (grantFor: string | null, body = "# HELP x y\n") =>
  createMetricsRoute({
    path: "/metrics",
    secretHeader: "x-admin-secret",
    authorize: (candidate): CapabilityGrant | null =>
      candidate !== null && candidate === grantFor ? { superset: false } : null,
    render: () => body,
  });

describe("createMetricsRoute", () => {
  it("mounts a GET handler on the configured path", () => {
    expect(Object.keys(routeFor("s3cret"))).toEqual(["/metrics"]);
  });

  it("refuses a scrape carrying no secret", async () => {
    const response = await routeFor("s3cret")["/metrics"]!.GET(request());

    expect(response.status).toBe(401);
  });

  it("refuses a scrape carrying the wrong secret", async () => {
    const response = await routeFor("s3cret")["/metrics"]!.GET(request("wrong"));

    expect(response.status).toBe(401);
  });

  it("serves the exposition in the Prometheus text format", async () => {
    const response = await routeFor("s3cret", "metric 1\n")["/metrics"]!.GET(request("s3cret"));

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("text/plain; version=0.0.4; charset=utf-8");
    expect(await response.text()).toBe("metric 1\n");
  });

  it("renders at scrape time, not at mount time", async () => {
    let renders = 0;
    const route = createMetricsRoute({
      path: "/metrics",
      secretHeader: "x-admin-secret",
      authorize: () => ({ superset: false }),
      render: () => {
        renders++;
        return "";
      },
    });

    expect(renders).toBe(0);
    await route["/metrics"]!.GET(request("any"));
    expect(renders).toBe(1);
  });

  it("serves an exposition rendered asynchronously", async () => {
    const route = createMetricsRoute({
      path: "/metrics",
      secretHeader: "x-admin-secret",
      authorize: () => ({ superset: false }),
      render: async () => "metric 1\n",
    });

    const response = await route["/metrics"]!.GET(request("any"));

    expect(response.status).toBe(200);
    expect(await response.text()).toBe("metric 1\n");
  });

  it("answers 503 when the numbers are unavailable", async () => {
    const route = createMetricsRoute({
      path: "/metrics",
      secretHeader: "x-admin-secret",
      authorize: () => ({ superset: false }),
      render: async () => null,
    });

    const response = await route["/metrics"]!.GET(request("any"));

    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: "Metrics unavailable" });
  });

  it("asks for no numbers when it refuses the scrape", async () => {
    let renders = 0;
    const route = createMetricsRoute({
      path: "/metrics",
      secretHeader: "x-admin-secret",
      authorize: () => null,
      render: () => {
        renders++;
        return "";
      },
    });

    await route["/metrics"]!.GET(request("wrong"));

    expect(renders).toBe(0);
  });

  it.each<[string, Record<string, string>, number]>([
    ["a bearer token", { authorization: "Bearer s3cret" }, 200],
    ["the scheme in lower case", { authorization: "bearer s3cret" }, 200],
    ["the admin-secret header, as before", { "x-admin-secret": "s3cret" }, 200],
    [
      "a wrong header and a right bearer token",
      { "x-admin-secret": "nope", authorization: "Bearer s3cret" },
      200,
    ],
    ["a wrong secret", { authorization: "Bearer nope" }, 401],
    ["another scheme", { authorization: "Basic czNjcmV0" }, 401],
    ["a bearer token in another header", { "x-token": "Bearer s3cret" }, 401],
    ["nothing", {}, 401],
  ])("answers %s with %i", async (_name, headers, status) => {
    const response = await routeFor("s3cret")["/metrics"]!.GET(
      new Request("http://localhost/metrics", { headers }),
    );

    expect(response.status).toBe(status);
  });
});
