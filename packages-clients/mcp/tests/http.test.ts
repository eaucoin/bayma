/** A session over HTTP: what opens it, and what asks within it. */
import { expect, live } from "@bayma/testing";
import { Effect, Exit, Scope } from "effect";

import {
  isInitializeRequest,
  makeHttpSession,
  makeMcpServer,
} from "../src/index.ts";
import { DEFINITION } from "./support.ts";

const INITIALIZE = {
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "test", version: "1.0.0" },
  },
};
const CALL = {
  jsonrpc: "2.0",
  id: 2,
  method: "tools/call",
  params: { name: "greet", arguments: { name: "ann" } },
};

const asking = (more: Readonly<Record<string, string>> = {}) =>
  new Request("http://localhost/mcp", {
    method: "POST",
    headers: {
      accept: "application/json, text/event-stream",
      "content-type": "application/json",
      ...more,
    },
  });

live(
  "its first request opens a session, whose others name it, and it is over as it closes",
  Effect.gen(function* () {
    const scope = yield* Scope.make();
    const server = yield* Scope.provide(makeMcpServer(DEFINITION), scope);
    const opened: Array<string> = [];
    const { transport, handle } = yield* makeHttpSession("s-1", () => {
      opened.push("s-1");
    });
    const served = yield* server.connect(transport, "tcp");
    expect([
      isInitializeRequest(INITIALIZE),
      isInitializeRequest(CALL),
    ]).toEqual([true, false]);
    const first = yield* handle(asking(), INITIALIZE);
    expect(opened).toEqual(["s-1"]);
    expect(first.headers.get("mcp-session-id")).toBe("s-1");
    yield* Effect.promise(() => first.text());

    const answer = yield* handle(asking({ "mcp-session-id": "s-1" }), CALL);
    expect(yield* Effect.promise(() => answer.text())).toContain(
      "hello ann of s-1",
    );
    const other = yield* handle(asking({ "mcp-session-id": "s-2" }), CALL);
    expect(other.status).toBe(404);

    yield* served.close;
    yield* served.closed;
    yield* Scope.close(scope, Exit.void);
  }),
);
