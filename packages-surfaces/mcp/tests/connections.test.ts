/** What becomes of a client's connection: between its requests, while the server does not run, and as it stops. */
import { settled, until } from "@bayma/sessions/testing";
import { expect, live, slow } from "@bayma/testing";
import { Duration, Effect, type Scope } from "effect";
import { TestClock, TestConsole } from "effect/testing";
// eslint-disable-next-line no-restricted-imports -- what the server relies on of it
import * as Http from "node:http";

import { PING, serving } from "./http-support.ts";

const STATUS = "GET /status HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n";

/** A client's connection, open until the scope ends. */
interface Connection {
  readonly write: (text: string) => Effect.Effect<void>;
  /** The head of each answer to have come on it, once there are `count`. */
  readonly heads: (count: number) => Effect.Effect<ReadonlyArray<string>>;
  readonly isClosed: () => boolean;
}

const connected = (
  port: number,
): Effect.Effect<Connection, never, Scope.Scope> =>
  Effect.gen(function* () {
    let said = "";
    let isClosed = false;
    const socket = yield* Effect.acquireRelease(
      Effect.promise(() =>
        Bun.connect({
          hostname: "127.0.0.1",
          port,
          socket: {
            data: (_, bytes) => {
              said += new TextDecoder().decode(bytes);
            },
            close: () => {
              isClosed = true;
            },
          },
        }),
      ),
      (open) => Effect.sync(() => open.end()),
    );
    const heads = () => said.match(/^HTTP\/1\.1 .*?\r\n\r\n/gmsu) ?? [];
    return {
      write: (text) => Effect.sync(() => void socket.write(text)),
      heads: (count) =>
        Effect.map(
          until(
            `${count} requests are answered`,
            () => heads().length >= count,
          ),
          heads,
        ),
      isClosed: () => isClosed,
    };
  });

/** What the first line of each of `heads` says. */
const statuses = (heads: ReadonlyArray<string>): ReadonlyArray<string> =>
  heads.map((head) => head.slice("HTTP/1.1 ".length, head.indexOf("\r\n")));

live(
  "a connection is kept for a next request, for as long as it is told",
  Effect.gen(function* () {
    const { http } = yield* serving({ keepAlive: Duration.minutes(10) });
    const connection = yield* connected(http.port);
    yield* connection.write(STATUS);
    const [head = ""] = yield* connection.heads(1);
    expect(head.toLowerCase()).toContain("\r\nkeep-alive: timeout=600\r\n");
    yield* connection.write(STATUS);
    expect(statuses(yield* connection.heads(2))).toEqual(["200 OK", "200 OK"]);
  }),
);

live(
  "a request for no host that can be is refused",
  Effect.gen(function* () {
    const { http } = yield* serving();
    const connection = yield* connected(http.port);
    yield* connection.write("GET /status HTTP/1.1\r\nHost: [\r\n\r\n");
    expect(statuses(yield* connection.heads(1))).toEqual(["403 Forbidden"]);
  }),
);

live(
  "a client's request keeps it from when it comes, however long its body takes",
  Effect.gen(function* () {
    const { http, open, released } = yield* serving({
      idle: Duration.minutes(1),
    });
    const id = yield* open;
    const connection = yield* connected(http.port);
    const body = JSON.stringify(PING);
    yield* connection.write(
      [
        "POST /mcp HTTP/1.1",
        "Host: 127.0.0.1",
        "Accept: application/json, text/event-stream",
        "Content-Type: application/json",
        `Mcp-Session-Id: ${id}`,
        `Content-Length: ${body.length}`,
        "\r\n",
      ].join("\r\n"),
    );
    yield* settled;
    yield* TestClock.adjust("1 hour");
    yield* settled;
    expect(released).toEqual([]);
    yield* connection.write(body);
    expect(statuses(yield* connection.heads(1))).toEqual(["200 OK"]);
  }).pipe(Effect.provide([TestClock.layer(), TestConsole.layer])),
);

live(
  "a server that stops closes the connection of a client's stream as it ends that",
  Effect.gen(function* () {
    const { http, open } = yield* serving();
    const id = yield* open;
    const connection = yield* connected(http.port);
    yield* connection.write(
      `GET /mcp HTTP/1.1\r\nHost: 127.0.0.1\r\nAccept: text/event-stream\r\nMcp-Session-Id: ${id}\r\n\r\n`,
    );
    yield* connection.heads(1);
    // node:http's own allowance for it would be a second.
    yield* http.close;
    yield* until("it is closed", connection.isClosed);
  }),
);

// A restored server runs on before its pages are all in, and stops mid-turn of its event loop while it
// waits for one, however long that takes. The timers that came due meanwhile run before what came is read.
slow(
  "a request that came while the server did not run is answered, though its connection's time ended meanwhile",
  "node:http keeps a connection for a second more than it is told",
  Effect.gen(function* () {
    const { http } = yield* serving({ keepAlive: Duration.millis(100) });
    const connection = yield* connected(http.port);
    yield* connection.write(STATUS);
    yield* connection.heads(1);
    yield* connection.write(STATUS);
    yield* Effect.sync(() => {
      Bun.sleepSync(1500);
    });
    expect(statuses(yield* connection.heads(2))).toEqual(["200 OK", "200 OK"]);
  }),
);

// The server leaves the time a request's headers may take as it is, under the time it keeps a connection.
slow(
  "node:http counts none of the time a connection was idle against its next request's headers",
  "a connection is idle for longer than headers may take",
  Effect.gen(function* () {
    const server = yield* Effect.acquireRelease(
      Effect.callback<Http.Server>((resume) => {
        const made = Http.createServer(
          {
            headersTimeout: 100,
            requestTimeout: 200,
            connectionsCheckingInterval: 20,
            keepAliveTimeout: 10_000,
          },
          (_, response) => response.end(),
        );
        made.listen(0, "127.0.0.1", () => {
          resume(Effect.succeed(made));
        });
      }),
      (made) => Effect.sync(() => made.close()),
    );
    const address = server.address();
    const port =
      typeof address === "object" && address !== null ? address.port : 0;
    const connection = yield* connected(port);
    yield* connection.write(STATUS);
    yield* connection.heads(1);
    yield* Effect.sleep("500 millis");
    yield* connection.write(STATUS);
    expect(statuses(yield* connection.heads(2))).toEqual(["200 OK", "200 OK"]);
  }),
);
