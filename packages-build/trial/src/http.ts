/** A bayma serving MCP over HTTP, asked by as many clients as a test has. */
import {
  Effect,
  Option,
  Ref,
  Result,
  Schedule,
  Schema,
  type Scope,
  Stream,
} from "effect";
import {
  FetchHttpClient,
  HttpClient,
  HttpClientRequest,
  type HttpMethod,
} from "effect/http";

import { type Asked, ServerFailed } from "./server.ts";

type Json = Schema.Json;

const Answer = Schema.fromJsonString(
  Schema.Struct({
    result: Schema.optionalKey(Schema.Json),
    error: Schema.optionalKey(Schema.Json),
  }),
);

/** What a server asks of a client to hear that it is there still. */
const Ping = Schema.fromJsonString(
  Schema.Struct({
    id: Schema.Union([Schema.String, Schema.Number]),
    method: Schema.Literal("ping"),
  }),
);

/** What is asked of a server over HTTP, besides MCP's own. */
export interface Asking {
  readonly headers?: Readonly<Record<string, string>>;
  /** What is sent, as JSON. */
  readonly body?: Json;
}

/** What it answered. */
export interface Reply {
  readonly status: number;
  readonly headers: Readonly<Record<string, string | undefined>>;
  readonly text: string;
}

/** What a line of a stream with a message begins with. */
const DATA = "data: ";

/** The message in `text`: it alone, or the last of a stream. */
const messageIn = (text: string): string =>
  text
    .split("\n")
    .findLast((line) => line.startsWith(DATA))
    ?.slice(DATA.length) ?? text;

const ask = (
  port: number,
  method: HttpMethod.HttpMethod,
  path: string,
  { headers = {}, body }: Asking = {},
) => {
  const asked = HttpClientRequest.make(method)(
    `http://127.0.0.1:${port}${path}`,
    { headers: { accept: "application/json, text/event-stream", ...headers } },
  );
  return HttpClient.execute(
    body === undefined
      ? asked
      : HttpClientRequest.bodyText(
          asked,
          JSON.stringify(body),
          "application/json",
        ),
  ).pipe(
    // What a test says of its trace goes as it says it.
    Effect.provideService(HttpClient.TracerPropagationEnabled, false),
    Effect.provide(FetchHttpClient.layer),
  );
};

/** Asks the server at `port` of this machine `path`. */
export const request = Effect.fn("request")(function* (
  ...asked: Parameters<typeof ask>
) {
  const reply = yield* ask(...asked);
  return {
    status: reply.status,
    headers: reply.headers,
    text: yield* reply.text,
  } satisfies Reply;
});

/** Waits for the server at `port` to answer, for half a minute. */
export const answers = (port: number): Effect.Effect<void, ServerFailed> =>
  request(port, "GET", "/status").pipe(
    Effect.retry({ schedule: Schedule.spaced("50 millis"), times: 600 }),
    Effect.mapError(
      (error) => new ServerFailed({ doing: "starting", said: error.message }),
    ),
    Effect.asVoid,
  );

/** A client, and the stream it holds open for what it is told unasked. */
export interface Streaming extends Asked {
  /**
   * Opens the stream, which the scope's end closes, and answers each ping that comes on it: a client
   * that holds none, or answers none, may be taken for gone.
   */
  readonly stream: Effect.Effect<void, ServerFailed, Scope.Scope>;
}

/** Where a client reaches its server, and what each of its requests carries. */
export interface Reached {
  readonly port: number;
  readonly headers?: Readonly<Record<string, string>>;
}

/** A client of the server that `reached` says, as each of its requests goes. */
export const clientOf = (
  reached: Effect.Effect<Reached>,
): Effect.Effect<Streaming> =>
  Effect.gen(function* () {
    const session = yield* Ref.make(Option.none<string>());
    const last = yield* Ref.make(0);
    const own = Effect.gen(function* () {
      const id = yield* Ref.get(session);
      const { port, headers } = yield* reached;
      return {
        port,
        headers: {
          ...headers,
          ...Option.match(id, {
            onNone: () => ({}),
            onSome: (opened) => ({ "mcp-session-id": opened }),
          }),
        },
      };
    });
    const post = Effect.fnUntraced(function* (method: string, body: Json) {
      const { port, headers } = yield* own;
      const reply = yield* request(port, "POST", "/mcp", {
        headers,
        body,
      }).pipe(
        Effect.mapError(
          (error) =>
            new ServerFailed({
              doing: `asking ${method}`,
              said: error.message,
            }),
        ),
      );
      const opened = reply.headers["mcp-session-id"];
      if (opened !== undefined) {
        yield* Ref.set(session, Option.some(opened));
      }
      return reply;
    });
    return {
      ask: Effect.fn("ask")(function* (method, params) {
        const id = yield* Ref.updateAndGet(last, (now) => now + 1);
        const { status, text } = yield* post(method, {
          jsonrpc: "2.0",
          id,
          method,
          params,
        });
        const answered = Schema.decodeResult(Answer)(messageIn(text));
        return yield* Result.match(answered, {
          onFailure: () =>
            Effect.fail(
              new ServerFailed({
                doing: `asking ${method}`,
                said: `${status}: ${text}`,
              }),
            ),
          onSuccess: ({ result = null, error }) =>
            Effect.succeed(error === undefined ? result : { error }),
        });
      }),
      tell: (method) => Effect.ignore(post(method, { jsonrpc: "2.0", method })),
      stream: Effect.gen(function* () {
        const { port, headers } = yield* own;
        const { stream } = yield* ask(port, "GET", "/mcp", { headers });
        yield* stream.pipe(
          Stream.decodeText(),
          Stream.splitLines,
          Stream.runForEach((line) =>
            Option.match(
              Schema.decodeOption(Ping)(
                line.startsWith(DATA) ? line.slice(DATA.length) : "",
              ),
              {
                onNone: () => Effect.void,
                onSome: ({ id, method }) =>
                  post(method, { jsonrpc: "2.0", id, result: {} }),
              },
            ),
          ),
          Effect.ignore,
          Effect.forkScoped,
        );
      }).pipe(
        Effect.mapError(
          (error) =>
            new ServerFailed({ doing: "streaming", said: error.message }),
        ),
      ),
    } satisfies Streaming;
  });
