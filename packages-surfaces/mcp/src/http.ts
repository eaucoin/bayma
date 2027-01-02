/** The server as its clients reach it over HTTP. */
import { failureDetail } from "@bayma/core/failure";
import { type NoToken } from "@bayma/core/token-file";
import {
  isInitializeRequest,
  makeMcpServer,
  type McpDefinition,
  refusedAsForeign,
} from "@bayma/mcp";
import { Sandbox } from "@bayma/sandbox";
import { type Sessions } from "@bayma/sessions";
import { report } from "@bayma/telemetry";
import {
  Cause,
  type Duration,
  Effect,
  Fiber,
  type FileSystem,
  Option,
  type PlatformError,
  Ref,
  Schema,
  type Scope,
} from "effect";

import { bearerOf } from "./bearer.ts";
import {
  type HttpClient,
  type HttpClients,
  type Keeping,
  makeHttpClient,
} from "./clients.ts";
import { type Asked, listen, type ListenFailed } from "./listening.ts";

const MOST_BODY_BYTES = 8 * 1024 * 1024;

/**
 * The longest a request waits for a saved server to run on, in seconds of the time it runs: long enough
 * for a restored sandbox's hook to reach it.
 */
const HELD_SECONDS = 10;

/**
 * Where a host that runs bayma asks whether it has execs to run, to release it once it has none: a GET
 * answers the server's activity as JSON.
 */
export const STATUS_PATH = "/status";

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "::1", "localhost"]);

/** An MCP session's id, as the server makes one: a UUID. */
const SESSION_ID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;

export interface HttpOptions extends Keeping {
  readonly host: string;
  readonly port: number;
  /** The path MCP is served at. */
  readonly path: string;
  /** How long a client's connection is kept open idle for its next request. */
  readonly keepAlive: Duration.Duration;
  /**
   * The file whose token every request must carry as its bearer, where there is one. It is read as the
   * server starts, and again as its sandbox is restored, for a restored server to answer its new host's
   * token alone.
   */
  readonly tokenFile: Option.Option<string>;
}

export interface HttpServing {
  /** The port it listens on. */
  readonly port: number;
  readonly endIdle: Effect.Effect<void>;
  /** What a restore of its sandbox asks of it. */
  readonly restored: Effect.Effect<void, NoToken | PlatformError.PlatformError>;
  /** Waits for it to fail. */
  readonly failed: Effect.Effect<ListenFailed>;
  /** Ends its clients' sessions, takes no more, and waits for all it was asked to be answered. */
  readonly close: Effect.Effect<void>;
}

const empty = (
  status: number,
  headers: Readonly<Record<string, string>> = {},
): Response => new Response(null, { status, headers });

const json = (status: number, body: Schema.Json): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

/** A refusal, as JSON-RPC has an error. */
const refused = (status: number, code: number, message: string): Response =>
  json(status, { jsonrpc: "2.0", error: { code, message }, id: null });

const decodeJson = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Unknown),
);

/** What a request's body says, nothing where it has none, or why it is refused. */
const bodyOf = (asked: Asked) =>
  Effect.gen(function* () {
    const length = asked.headers.get("content-length");
    const isLengthKnown =
      length === null ||
      (/^\d+$/u.test(length) && Number.isSafeInteger(Number(length)));
    const body = yield* Effect.orDie(asked.read(MOST_BODY_BYTES));
    if (!isLengthKnown) {
      return yield* Effect.fail(
        refused(400, -32_600, "invalid content-length header"),
      );
    }
    if (Option.isNone(body)) {
      return yield* Effect.fail(
        refused(
          413,
          -32_001,
          `MCP request body exceeds ${MOST_BODY_BYTES} bytes`,
        ),
      );
    }
    return body.value.length === 0
      ? undefined
      : yield* Effect.mapError(
          Effect.fromOption(decodeJson(new TextDecoder().decode(body.value))),
          () => refused(400, -32_700, "invalid JSON request body"),
        );
  });

/** Answers a request, for a stream or to end it, of the client whose session it `named`. */
const ofSession = (
  clients: HttpClients,
  asked: Asked,
  request: Request,
  named: string | null,
) =>
  Effect.gen(function* () {
    if (named === null) {
      return new Response("missing MCP session", { status: 400 });
    }
    const client = clients.get(named);
    if (client === undefined) {
      return new Response("unknown MCP session", { status: 404 });
    }
    const isStream = asked.method === "GET";
    yield* (isStream ? client.holdStream : client.hold)(asked.ended);
    const reply = yield* client.session.handle(request);
    // What an ended session controlled is free once its client is told that it ended.
    yield* isStream || !reply.ok ? Effect.void : client.close;
    return reply;
  });

/** Serves what `definition` says over HTTP to `clients`, until the scope ends. */
export const serveHttp = (
  { host, port, path, keepAlive, tokenFile, ...keeping }: HttpOptions,
  {
    definition,
    sessions,
    clients,
  }: {
    readonly definition: McpDefinition;
    readonly sessions: Pick<Sessions["Service"], "activity" | "releaseActor">;
    readonly clients: HttpClients;
  },
): Effect.Effect<
  HttpServing,
  ListenFailed | NoToken | PlatformError.PlatformError,
  FileSystem.FileSystem | Sandbox | Scope.Scope
> =>
  Effect.gen(function* () {
    const services = yield* Effect.context<FileSystem.FileSystem | Sandbox>();
    const sandbox = yield* Sandbox;
    const scope = yield* Effect.scope;
    const server = yield* makeMcpServer(definition);
    const isLoopback = LOOPBACK_HOSTS.has(host.toLowerCase());
    const readBearer = Option.match(tokenFile, {
      onNone: () => Effect.succeed(() => true),
      onSome: bearerOf,
    });
    const isAuthorized = yield* Ref.make(yield* readBearer);
    const opening = new Set<string>();

    /** Opens a client's session with the request that asks for one, and answers it. */
    const open = (asked: Asked, request: Request, body: unknown, id: string) =>
      Effect.gen(function* () {
        if (clients.has(id) || opening.has(id)) {
          return refused(409, -32_000, "the MCP session named is open already");
        }
        opening.add(id);
        const client: HttpClient = yield* Effect.orDie(
          makeHttpClient({
            id,
            clients,
            server,
            sessions,
            keeping,
            scope,
            opened: () => {
              clients.set(id, client);
            },
          }),
        );
        yield* client.hold(asked.ended);
        const reply = yield* client.session.handle(request, body);
        // One its first request did not open is no one's.
        yield* clients.has(id) ? Effect.void : client.close;
        return reply;
      }).pipe(Effect.ensuring(Effect.sync(() => opening.delete(id))));

    const post = (asked: Asked, request: Request, named: string | null) =>
      Effect.gen(function* () {
        // A request holds its client's session open from when it comes, not once its body has, which
        // may be past the idle timeout.
        const existing = named === null ? undefined : clients.get(named);
        yield* existing?.hold(asked.ended) ?? Effect.void;
        const body = yield* bodyOf(asked);
        const opens = isInitializeRequest(body);
        if (named === null) {
          return opens
            ? yield* open(asked, request, body, crypto.randomUUID())
            : refused(
                400,
                -32_000,
                "missing MCP session and initialize request",
              );
        }
        // An initialize may name the session it is to open, as a proxy that answered its client before
        // the server ran does: with an id not in use, of the form the server's own have.
        if (existing === undefined && SESSION_ID.test(named) && opens) {
          return yield* open(asked, request, body, named);
        }
        return existing !== undefined && clients.get(named) === existing
          ? yield* existing.session.handle(request, body)
          : refused(404, -32_004, "unknown MCP session");
      }).pipe(Effect.catch(Effect.succeed));

    const answer = (asked: Asked) =>
      Effect.gen(function* () {
        // A restored server runs before it hears of the restore, which may replace its token: while it
        // is saved, a request waits for it to run on, and one it does not in time is to be sent again.
        if (!(yield* sandbox.resumesWithin(HELD_SECONDS))) {
          return empty(503, { "retry-after": "1" });
        }
        // What is asked for is the request's target alone: its Host is whoever sent it's to say, and is
        // no part of where it goes.
        const url = URL.parse(asked.target, "http://bayma.invalid");
        const request = new Request(url?.href ?? "http://bayma.invalid", {
          method: asked.method,
          headers: asked.headers,
        });
        const foreign = isLoopback ? refusedAsForeign(request) : Option.none();
        if (Option.isSome(foreign)) {
          return foreign.value;
        }
        const authorized = yield* Ref.get(isAuthorized);
        if (!authorized(asked.headers.get("authorization"))) {
          // A connection is kept alive for a client the server serves: one it refuses holds none of
          // its sockets.
          return empty(401, {
            "www-authenticate": "Bearer",
            connection: "close",
          });
        }
        if (url === null) {
          return new Response("invalid request target", { status: 400 });
        }
        if (url.pathname === STATUS_PATH) {
          return asked.method === "GET"
            ? json(200, { ...(yield* sessions.activity) })
            : empty(405, { allow: "GET" });
        }
        if (url.pathname !== path) {
          return empty(404);
        }
        const named = asked.headers.get("mcp-session-id");
        if (asked.method === "POST") {
          return yield* post(asked, request, named);
        }
        return asked.method === "GET" || asked.method === "DELETE"
          ? yield* ofSession(clients, asked, request, named)
          : empty(405);
      }).pipe(
        Effect.provideContext(services),
        Effect.catchCause((cause) =>
          Effect.as(
            report(failureDetail(Cause.squash(cause)), {}, "Error"),
            refused(500, -32_603, "internal server error"),
          ),
        ),
      );

    const listening = yield* listen({ host, port, keepAlive }, answer);
    return {
      port: listening.port,
      endIdle: listening.endIdle,
      failed: listening.failed,
      restored: Effect.gen(function* () {
        // The restored sandbox may serve another host, with a token of its own; with none it can read,
        // it lets no request in.
        yield* Ref.set(isAuthorized, () => false);
        yield* Ref.set(isAuthorized, yield* readBearer);
      }).pipe(
        // Clients lost their connections: each has as long from now as it ever had to come back in.
        Effect.ensuring(
          Effect.suspend(() =>
            Effect.forEach([...clients.values()], (each) => each.startAgain, {
              discard: true,
            }),
          ),
        ),
        Effect.provideContext(services),
      ),
      close: Effect.gen(function* () {
        const closing = yield* Effect.forkChild(listening.close, {
          startImmediately: true,
        });
        yield* Effect.forEach([...clients.values()], (each) => each.close, {
          concurrency: "unbounded",
          discard: true,
        });
        yield* listening.endIdle;
        yield* Fiber.join(closing);
      }),
    };
  });
