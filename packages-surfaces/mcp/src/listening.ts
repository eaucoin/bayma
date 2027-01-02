/**
 * An HTTP server of this process's, and the connections it keeps. It is node:http's, as Bun's own closes
 * a connection idle for more than four minutes, and cannot end those idle alone.
 */
import { failureMessage } from "@bayma/core/failure";
import {
  Bytes,
  Deferred,
  Duration,
  Effect,
  Fiber,
  FiberSet,
  Latch,
  Option,
  Schema,
  type Scope,
} from "effect";
// eslint-disable-next-line no-restricted-imports -- this is where HTTP is served
import * as Http from "node:http";
// eslint-disable-next-line no-restricted-imports -- this is where HTTP is served: how a response ended
import { finished } from "node:stream";

/** A server could not listen where it was told to, or failed as it did. */
export class ListenFailed extends Schema.TaggedError<ListenFailed>()(
  "ListenFailed",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return failureMessage(this.cause);
  }
}

/** A client went away before it had sent its request whole. */
export class RequestEnded extends Schema.TaggedError<RequestEnded>()(
  "RequestEnded",
  {},
) {
  override get message(): string {
    return "the request ended before its body had come whole";
  }
}

/** A request, as it came. */
export interface Asked {
  readonly method: string;
  /** What was asked for, as it was sent. */
  readonly target: string;
  readonly headers: Headers;
  /** Reads its body whole, which is none where it is of more bytes than `most`. */
  readonly read: (
    most: number,
  ) => Effect.Effect<Option.Option<Uint8Array>, RequestEnded>;
  /**
   * Waits for its response to have ended: as it is complete, or as its connection is closed, reset, or
   * fails, however cleanly or not.
   */
  readonly ended: Effect.Effect<void>;
}

export interface Listening {
  readonly port: number;
  /** Ends the connections that are idle, kept open for a next request. */
  readonly endIdle: Effect.Effect<void>;
  /** Takes no new connection, keeps none for a next request, and waits for all there are to end. */
  readonly close: Effect.Effect<void>;
  /** Waits for the server to fail. */
  readonly failed: Effect.Effect<ListenFailed>;
}

const readBody = (request: Http.IncomingMessage, most: number) =>
  Effect.callback<Option.Option<Uint8Array>, RequestEnded>((resume) => {
    const chunks: Array<Uint8Array> = [];
    let length = 0;
    request.on("data", (chunk: Uint8Array) => {
      length += chunk.length;
      // What is too long is read on, for its client to read why it is refused.
      if (length <= most) {
        chunks.push(chunk);
      }
    });
    request.once("end", () => {
      resume(
        Effect.succeed(
          length <= most ? Option.some(Bytes.concat(chunks)) : Option.none(),
        ),
      );
    });
    const gone = (): void => {
      resume(Effect.fail(new RequestEnded()));
    };
    request.once("error", gone);
    request.once("close", gone);
  });

/** Writes what `body` streams, until it or `response` ends. */
const stream = (
  body: ReadableStream<Uint8Array>,
  response: Http.ServerResponse,
  ended: Effect.Effect<void>,
): Effect.Effect<void> =>
  Effect.acquireUseRelease(
    Effect.sync(() => body.getReader()),
    (reader) =>
      Effect.gen(function* () {
        for (;;) {
          const { done, value } = yield* Effect.promise(() => reader.read());
          if (done) {
            return;
          }
          if (!response.write(value)) {
            yield* Effect.callback<void>((resume) => {
              response.once("drain", () => {
                resume(Effect.void);
              });
            });
          }
        }
      }).pipe(Effect.raceFirst(ended)),
    (reader) => Effect.promise(() => reader.cancel()),
  );

const send = (
  reply: Response,
  response: Http.ServerResponse,
  ended: Effect.Effect<void>,
): Effect.Effect<void> =>
  Effect.gen(function* () {
    const { body, status, headers } = reply;
    const isStream =
      body !== null &&
      headers.get("content-type")?.startsWith("text/event-stream") === true;
    const whole = isStream
      ? undefined
      : yield* Effect.promise(() => reply.bytes());
    if (response.destroyed) {
      return;
    }
    response.writeHead(status, Object.fromEntries(headers));
    if (isStream) {
      // Its client waits for the head, whenever something is streamed.
      response.flushHeaders();
      yield* stream(body, response, ended);
    }
    response.end(whole);
  });

const portOf = (server: Http.Server): number => {
  const address = server.address();
  return typeof address === "object" && address !== null ? address.port : 0;
};

/**
 * Answers the requests that come to `host` and `port` as `answer` says, until the scope ends, each
 * connection kept open idle for `keepAlive`.
 */
export const listen = (
  {
    host,
    port,
    keepAlive,
  }: {
    readonly host: string;
    readonly port: number;
    readonly keepAlive: Duration.Duration;
  },
  answer: (asked: Asked) => Effect.Effect<Response>,
): Effect.Effect<Listening, ListenFailed, Scope.Scope> =>
  Effect.gen(function* () {
    const failed = yield* Deferred.make<ListenFailed>();
    const run = yield* FiberSet.makeRuntime();
    const server = Http.createServer((request, response) => {
      const ended = Latch.makeUnsafe();
      finished(response, () => {
        ended.openUnsafe();
      });
      const headers = new Headers();
      for (const [name, values = []] of Object.entries(
        request.headersDistinct,
      )) {
        for (const value of values) {
          headers.append(name, value);
        }
      }
      run(
        answer({
          method: request.method ?? "",
          target: request.url ?? "",
          headers,
          read: (most) => readBody(request, most),
          ended: ended.await,
        }).pipe(
          Effect.flatMap((reply) => send(reply, response, ended.await)),
          // Whatever became of it, its connection is not left waiting.
          Effect.ensuring(
            Effect.sync(() => {
              if (!response.writableEnded) {
                response.destroy();
              }
            }),
          ),
        ),
      );
    });
    server.keepAliveTimeout = Duration.toMillis(keepAlive);
    // node:http closes a connection as its keep-alive timeout fires, before it reads a request that came
    // while it did not run, as a restored server does not while its pages come in. What came by then is
    // read first: this only delays a close that timeout makes.
    server.on("timeout", (socket: Http.IncomingMessage["socket"]) => {
      const read = socket.bytesRead;
      setImmediate(() => {
        if (socket.bytesRead === read) {
          socket.destroy();
        }
      });
    });

    const closed = Effect.callback<void>((resume) => {
      server.close(() => {
        resume(Effect.void);
      });
    });
    yield* Effect.acquireRelease(
      Effect.callback<void, ListenFailed>((resume) => {
        server.once("error", (cause) => {
          resume(Effect.fail(new ListenFailed({ cause })));
        });
        server.listen(port, host, () => {
          resume(Effect.void);
        });
      }),
      () =>
        Effect.andThen(
          Effect.forkChild(closed, { startImmediately: true }),
          (closing) => {
            server.closeAllConnections();
            return Fiber.join(closing);
          },
        ),
    );
    server.on("error", (cause) => {
      Deferred.doneUnsafe(failed, Effect.succeed(new ListenFailed({ cause })));
    });

    return {
      port: portOf(server),
      endIdle: Effect.sync(() => {
        server.closeIdleConnections();
      }),
      close: Effect.suspend(() => {
        // One whose response ends later still is closed as node:http's allowance runs out, a second on.
        server.keepAliveTimeout = 1;
        return closed;
      }),
      failed: Deferred.await(failed),
    };
  });
