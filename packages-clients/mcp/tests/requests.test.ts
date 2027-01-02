/** What is recorded of a client's requests. */
import { joined, makeKeeping, refusal } from "@bayma/mcp/testing";
import { expect, live } from "@bayma/testing";
import { Effect, Metric, Option, Tracer } from "effect";

import { DEFINITION } from "./support.ts";

const TRACE = "0af7651916cd43dd8448eb211c80319c";
const PARENT = "b7ad6b7169203331";

live(
  "each request has a span of its own, in its client's trace where it says one, and how long it took is counted",
  Effect.gen(function* () {
    const { spans, tracer } = makeKeeping();
    const asked = Effect.gen(function* () {
      const { client, served } = yield* joined(DEFINITION);
      yield* Effect.promise(() =>
        client.callTool({
          name: "greet",
          arguments: { name: "ann" },
          _meta: { traceparent: `00-${TRACE}-${PARENT}-01` },
        }),
      );
      yield* Effect.promise(() => client.callTool({ name: "greet" }));
      yield* refusal(() => client.readResource({ uri: "greeter:///none" }));
      yield* Effect.promise(() => client.close());
      yield* served.closed;
      return yield* Metric.snapshot;
    });
    const metrics = yield* asked.pipe(
      Effect.scoped,
      Effect.provideService(Tracer.Tracer, tracer),
      Effect.provideService(Metric.MetricRegistry, new Map()),
    );
    expect(
      spans.map(({ name, kind, parent, attributes }) => ({
        name,
        kind,
        parent: Option.getOrElse(parent, () => "none"),
        attributes,
      })),
    ).toMatchInlineSnapshot(`
      [
        {
          "attributes": {
            "jsonrpc.request.id": "0",
            "mcp.method.name": "initialize",
            "network.transport": "pipe",
          },
          "kind": "server",
          "name": "initialize",
          "parent": "none",
        },
        {
          "attributes": {
            "gen_ai.operation.name": "execute_tool",
            "gen_ai.tool.name": "greet",
            "jsonrpc.request.id": "1",
            "mcp.method.name": "tools/call",
            "network.transport": "pipe",
          },
          "kind": "server",
          "name": "tools/call greet",
          "parent": "b7ad6b7169203331",
        },
        {
          "attributes": {
            "error.type": "tool_error",
            "gen_ai.operation.name": "execute_tool",
            "gen_ai.tool.name": "greet",
            "jsonrpc.request.id": "2",
            "mcp.method.name": "tools/call",
            "network.transport": "pipe",
            "otel.status_code": "ERROR",
          },
          "kind": "server",
          "name": "tools/call greet",
          "parent": "none",
        },
        {
          "attributes": {
            "error.type": "-32602",
            "jsonrpc.request.id": "3",
            "mcp.method.name": "resources/read",
            "mcp.resource.uri": "greeter:///none",
            "network.transport": "pipe",
            "rpc.response.status_code": "-32602",
          },
          "kind": "server",
          "name": "resources/read",
          "parent": "none",
        },
      ]
    `);
    expect(metrics.map(({ id, attributes }) => [id, attributes]))
      .toMatchInlineSnapshot(`
      [
        [
          "mcp.server.operation.duration",
          {
            "mcp.method.name": "initialize",
            "network.transport": "pipe",
            "unit": "s",
          },
        ],
        [
          "mcp.server.operation.duration",
          {
            "gen_ai.tool.name": "greet",
            "mcp.method.name": "tools/call",
            "network.transport": "pipe",
            "unit": "s",
          },
        ],
        [
          "mcp.server.operation.duration",
          {
            "error.type": "tool_error",
            "gen_ai.tool.name": "greet",
            "mcp.method.name": "tools/call",
            "network.transport": "pipe",
            "unit": "s",
          },
        ],
        [
          "mcp.server.operation.duration",
          {
            "error.type": "-32602",
            "mcp.method.name": "resources/read",
            "network.transport": "pipe",
            "rpc.response.status_code": "-32602",
            "unit": "s",
          },
        ],
        [
          "mcp.server.session.duration",
          {
            "network.transport": "pipe",
            "unit": "s",
          },
        ],
      ]
    `);
  }),
);
