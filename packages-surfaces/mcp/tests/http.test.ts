/** Whom the server answers over HTTP, and how long it keeps its clients. */
import { settled, until } from "@bayma/sessions/testing";
import { expect, live } from "@bayma/testing";
import {
  Duration,
  Effect,
  Exit,
  Fiber,
  FileSystem,
  Option,
  Schema,
  Scope,
  Stream,
} from "effect";
import { TestClock, TestConsole } from "effect/testing";

import { actorOf } from "../src/index.ts";
import { ACTIVITY, INITIALIZE, PING, serving } from "./http-support.ts";

const NAMED = "0123abcd-0123-4567-89ab-0123456789ab";
const UNKNOWN = { "mcp-session-id": NAMED };
/** How long a client with no connection open may take to come back. */
const COMES_BACK_WITHIN = Duration.seconds(10);

const decodeAsked = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({ id: Schema.Int, method: Schema.Literal("ping") }),
  ),
);

/** A test whose clock is turned by hand, though its requests go over the machine's network. */
const onTurnedClock = <A, E, R>(body: Effect.Effect<A, E, R>) =>
  Effect.provide(body, [TestClock.layer(), TestConsole.layer]);

const refusal = (code: number, message: string): string =>
  JSON.stringify({ jsonrpc: "2.0", error: { code, message }, id: null });

live(
  "what is not for the server, or not as it is asked for, is refused, each as it is wrong",
  Effect.gen(function* () {
    const { ask } = yield* serving();
    for (const [method, asking, status, text] of [
      ["GET", { path: "/elsewhere" }, 404, ""],
      ["PUT", {}, 405, ""],
      ["POST", { path: "/status" }, 405, ""],
      ["GET", { path: "/status" }, 200, JSON.stringify(ACTIVITY)],
      ["GET", {}, 400, "missing MCP session"],
      ["DELETE", {}, 400, "missing MCP session"],
      ["GET", { headers: UNKNOWN }, 404, "unknown MCP session"],
      [
        "POST",
        { body: PING },
        400,
        refusal(-32_000, "missing MCP session and initialize request"),
      ],
      [
        "POST",
        { body: PING, headers: UNKNOWN },
        404,
        refusal(-32_004, "unknown MCP session"),
      ],
      [
        "POST",
        { body: INITIALIZE, headers: { "mcp-session-id": "mine" } },
        404,
        refusal(-32_004, "unknown MCP session"),
      ],
      [
        "POST",
        { body: "{" },
        400,
        refusal(-32_700, "invalid JSON request body"),
      ],
    ] as const) {
      const reply = yield* ask(method, asking);
      expect({
        method,
        asking,
        status: reply.status,
        text: yield* reply.text,
      }).toEqual({ method, asking, status, text });
    }
    const foreign = yield* ask("POST", {
      body: INITIALIZE,
      headers: { origin: "https://elsewhere.invalid" },
    });
    expect(foreign.status).toBe(403);
  }),
);

live(
  "a request's body of more than 8 MiB is refused, once it has come",
  Effect.gen(function* () {
    const { ask } = yield* serving();
    const reply = yield* ask("POST", {
      body: " ".repeat(8 * 1024 * 1024 + 1),
    });
    expect(reply.status).toBe(413);
    expect(yield* reply.text).toBe(
      refusal(-32_001, "MCP request body exceeds 8388608 bytes"),
    );
  }),
);

live(
  "a client's session is its own from its first request until it ends it, which frees what it controls",
  Effect.gen(function* () {
    const { ask, open, released, actors } = yield* serving();
    const id = yield* open;
    const headers = { "mcp-session-id": id };
    expect((yield* ask("POST", { headers, body: PING })).status).toBe(200);
    expect(released).toEqual([]);
    expect(yield* actors.isLive(actorOf(id))).toBe(true);

    expect((yield* ask("DELETE", { headers })).status).toBe(200);
    expect(released).toEqual([actorOf(id)]);
    expect(yield* actors.isLive(actorOf(id))).toBe(false);
    expect((yield* ask("POST", { headers, body: PING })).status).toBe(404);
  }),
);

live(
  "an initialize may name the session it opens, which one of them does",
  onTurnedClock(
    Effect.gen(function* () {
      const { ask } = yield* serving();
      const replies = yield* Effect.all(
        [1, 2].map(() => ask("POST", { headers: UNKNOWN, body: INITIALIZE })),
        { concurrency: "unbounded" },
      );
      const opened = replies.filter(({ status }) => status === 200);
      expect(opened.map(({ headers }) => headers["mcp-session-id"])).toEqual([
        NAMED,
      ]);
      expect(
        (yield* ask("POST", { headers: UNKNOWN, body: PING })).status,
      ).toBe(200);
    }),
  ),
);

live(
  "a token is asked of every request, and is read again as the sandbox is restored",
  Effect.gen(function* () {
    const files = yield* FileSystem.FileSystem;
    const tokenFile = yield* files.makeTempFileScoped();
    yield* files.writeFileString(tokenFile, "first\n");
    const { ask, http } = yield* serving({ tokenFile: Option.some(tokenFile) });
    const statusWith = (authorization: string) =>
      Effect.map(
        ask("GET", { path: "/status", headers: { authorization } }),
        ({ status }) => status,
      );
    const refused = yield* ask("GET", { path: "/status" });
    expect(refused.status).toBe(401);
    expect(refused.headers).toMatchObject({
      "www-authenticate": "Bearer",
      connection: "close",
    });
    expect(yield* statusWith("Bearer first")).toBe(200);

    yield* files.writeFileString(tokenFile, "second");
    expect(yield* statusWith("Bearer first")).toBe(200);
    yield* http.restored;
    expect(yield* statusWith("Bearer first")).toBe(401);
    expect(yield* statusWith("Bearer second")).toBe(200);

    yield* files.remove(tokenFile);
    expect(Exit.isFailure(yield* Effect.exit(http.restored))).toBe(true);
    expect(yield* statusWith("Bearer second")).toBe(401);
  }),
);

live(
  "a saved server holds a request until it runs on, or for ten seconds",
  onTurnedClock(
    Effect.gen(function* () {
      const { ask, sandbox } = yield* serving();
      yield* sandbox.save;
      const held = yield* Effect.forkChild(ask("GET", { path: "/status" }));
      yield* settled;
      expect(held.pollUnsafe()).toBeUndefined();
      yield* sandbox.resume;
      expect((yield* Fiber.join(held)).status).toBe(200);

      yield* sandbox.save;
      const late = yield* Effect.forkChild(ask("GET", { path: "/status" }));
      yield* settled;
      yield* TestClock.adjust("10 seconds");
      const reply = yield* Fiber.join(late);
      expect(reply.status).toBe(503);
      expect(reply.headers["retry-after"]).toBe("1");
    }),
  ),
);

live(
  "a client with nothing open may come back for ten seconds, and is closed once it is idle",
  onTurnedClock(
    Effect.gen(function* () {
      const { open, actors, released } = yield* serving({
        idle: Duration.minutes(1),
      });
      const actor = actorOf(yield* open);
      const waits = Effect.map(actors.returnsWithin(actor), Duration.toSeconds);
      yield* settled;
      expect(yield* waits).toBe(10);
      yield* TestClock.adjust("4 seconds");
      expect(yield* waits).toBe(6);
      expect(yield* actors.isLive(actor)).toBe(true);
      yield* TestClock.adjust("6 seconds");
      expect(yield* actors.isLive(actor)).toBe(false);

      expect(released).toEqual([]);
      yield* TestClock.adjust("50 seconds");
      yield* until("the client is closed", () => released.length > 0);
      expect(released).toEqual([actor]);
    }),
  ),
);

live(
  "a restore gives each client its time again, whole",
  onTurnedClock(
    Effect.gen(function* () {
      const { http, open, actors, sandbox, released } = yield* serving({
        idle: Duration.minutes(1),
      });
      const actor = actorOf(yield* open);
      yield* settled;
      yield* sandbox.save;
      yield* TestClock.adjust("1 hour");
      yield* settled;
      expect(yield* actors.isLive(actor)).toBe(true);
      expect(yield* actors.returnsWithin(actor)).toEqual(COMES_BACK_WITHIN);

      yield* sandbox.resume;
      yield* http.restored;
      yield* settled;
      expect(yield* actors.isLive(actor)).toBe(true);
      expect(yield* actors.returnsWithin(actor)).toEqual(COMES_BACK_WITHIN);
      yield* TestClock.adjust("59 seconds");
      yield* settled;
      expect(released).toEqual([]);
      yield* TestClock.adjust("1 second");
      yield* until("the client is closed", () => released.length > 0);
    }),
  ),
);

live(
  "a client that streams is kept while it answers pings, and is closed once it does not",
  onTurnedClock(
    Effect.gen(function* () {
      const { ask, open, released } = yield* serving({
        idle: Duration.minutes(1),
        ping: Duration.minutes(5),
      });
      const id = yield* open;
      const headers = { "mcp-session-id": id };
      const stream = yield* ask("GET", { headers });
      const pinged: Array<number> = [];
      yield* stream.stream.pipe(
        Stream.decodeText,
        Stream.splitLines,
        Stream.runForEach((line) =>
          Effect.sync(() => {
            if (line.startsWith("data: {")) {
              pinged.push(decodeAsked(line.slice("data: ".length)).id);
            }
          }),
        ),
        Effect.ignore,
        Effect.forkScoped,
      );
      yield* settled;
      yield* TestClock.adjust("5 minutes");
      yield* until("it is pinged", () => pinged.length === 1);
      const answered = yield* ask("POST", {
        headers,
        body: { jsonrpc: "2.0", id: pinged[0], result: {} },
      });
      expect(answered.status).toBe(202);
      yield* settled;
      yield* TestClock.adjust("5 minutes");
      yield* until("it is pinged again", () => pinged.length === 2);
      expect(released).toEqual([]);
      yield* TestClock.adjust("5 minutes");
      yield* until("the client is closed", () => released.length > 0);
      expect((yield* TestConsole.errorLines).join("\n")).toContain(
        `MCP HTTP client session ${id} answered no ping on its open stream within 300000 ms: it is closed, and its controller leases with it`,
      );
    }),
  ),
);

live(
  "a server that closes ends its clients' streams, and frees what they control",
  Effect.gen(function* () {
    const scope = yield* Scope.make();
    const { ask, open, http, released } = yield* Scope.provide(
      serving(),
      scope,
    );
    const id = yield* open;
    const stream = yield* ask("GET", { headers: { "mcp-session-id": id } });
    const read = yield* Effect.forkChild(Stream.runDrain(stream.stream));
    yield* settled;
    yield* http.close;
    yield* Fiber.join(read);
    expect(released).toEqual([actorOf(id)]);
    yield* Scope.close(scope, Exit.void);
  }),
);
