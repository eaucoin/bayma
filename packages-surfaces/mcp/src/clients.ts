/** The clients that come over HTTP: each an MCP session, held open by its requests and streams. */
import {
  type HttpSession,
  type McpClient,
  type McpFailed,
  type McpServer,
  makeHttpSession,
} from "@bayma/mcp";
import { Sandbox } from "@bayma/sandbox";
import { type Clients, type Sessions } from "@bayma/sessions";
import { report } from "@bayma/telemetry";
import { Clock, Duration, Effect, Exit, Latch, Ref, Scope } from "effect";

import { makeUpdates, type Updates } from "./updates.ts";

/**
 * A connected client holds a stream open for its whole MCP session, as Claude Code and Codex do, and
 * so stays live however long it idles. One stays live this long after its last connection ends, to
 * open a dropped stream again; after that, what it controls may be taken over, as when its process was
 * replaced or its connections were lost to a sandbox's restore.
 */
const COMES_BACK_WITHIN = Duration.seconds(10);

const ACTOR_PREFIX = "actor_mcp_http_";

/** Whom the client of the MCP session `id` is, to the sessions it controls. */
export const actorOf = (id: string): string => `${ACTOR_PREFIX}${id}`;

export interface HttpClient {
  readonly session: HttpSession;
  readonly tell: Updates;
  /** Counts a response as its open connection, until that has `ended`. */
  readonly hold: (ended: Effect.Effect<void>) => Effect.Effect<void>;
  /** The same of a stream of the server's messages, on which it is pinged. */
  readonly holdStream: (ended: Effect.Effect<void>) => Effect.Effect<void>;
  /** Whether it has a connection open, or had one a moment ago. */
  readonly isLive: Effect.Effect<boolean>;
  /** How long it may yet come back, where it has none open. */
  readonly returnsWithin: Effect.Effect<Duration.Duration>;
  /** Has it come back, and be idle, from now, as if its last connection had just ended. */
  readonly startAgain: Effect.Effect<void>;
  /** Ends its MCP session, and what it controls with it. */
  readonly close: Effect.Effect<void>;
}

/** The clients there are, by the ids of their MCP sessions. */
export type HttpClients = Map<string, HttpClient>;

/** What sessions ask of their actors, which `clients` are. */
export const clientsOf = (
  clients: HttpClients,
): (typeof Clients)["Service"] => {
  const byActor = (actorId: string): HttpClient | undefined =>
    actorId.startsWith(ACTOR_PREFIX)
      ? clients.get(actorId.slice(ACTOR_PREFIX.length))
      : undefined;
  return {
    // Every client may have subscribed to what it does not control.
    tell: (_, event) =>
      Effect.forEach([...clients.values()], ({ tell }) => tell(event), {
        discard: true,
      }),
    isLive: (actorId) => byActor(actorId)?.isLive ?? Effect.succeed(false),
    returnsWithin: (actorId) =>
      byActor(actorId)?.returnsWithin ?? Effect.succeed(Duration.zero),
  };
};

export interface Keeping {
  /** How long a client with no request or stream open is kept. */
  readonly idle: Duration.Duration;
  /**
   * How often a client that holds a stream open is pinged on it, and how long it has to answer.
   *
   * A stream open counts as the client alive only while the client answers: one whose process went on
   * holding it but no longer reads it, as a client does that took up a new MCP session without ending
   * the old, or whose connection a proxy holds open past the client's end, would hold what it controls
   * for ever. A ping out as any of its streams ends, as a proxy's recycling, a dropped connection or a
   * restore ends one, counts for nothing, and the stream open next is pinged anew. A wait ends only
   * once what had come by then is read, so a stall of the server alone closes no client that answered.
   */
  readonly ping: Duration.Duration;
}

/**
 * A client whose MCP session is `id`, which is `opened` as its first request is answered. It is one of
 * `clients` until it is closed, by its client, or here once it is idle or answers no ping.
 */
export const makeHttpClient = ({
  id,
  clients,
  server,
  sessions,
  keeping,
  scope: outer,
  opened,
}: {
  readonly id: string;
  readonly clients: HttpClients;
  readonly server: McpServer;
  readonly sessions: Pick<Sessions["Service"], "releaseActor">;
  readonly keeping: Keeping;
  readonly scope: Scope.Scope;
  readonly opened: () => void;
}): Effect.Effect<HttpClient, McpFailed, Sandbox> =>
  Effect.gen(function* () {
    const sandbox = yield* Sandbox;
    const scope = yield* Scope.fork(outer);
    let open = 0;
    let streams = 0;
    const lastEndedAt = yield* Ref.make(0);
    const idle = yield* Latch.make();
    const busy = yield* Latch.make();
    const startedAgain = yield* Latch.make();
    const streaming = yield* Latch.make();
    const streamless = yield* Latch.make(true);
    const streamEnded = yield* Latch.make();

    const session = yield* makeHttpSession(id, opened);
    const client: McpClient = yield* server.connect(session.transport, "tcp");
    const tell = yield* Scope.provide(makeUpdates(client), scope);

    const close = yield* Effect.cached(
      Effect.gen(function* () {
        clients.delete(id);
        yield* client.close;
        yield* sessions.releaseActor(actorOf(id));
        yield* Scope.close(scope, Exit.void);
      }),
    );
    // What closes it from within ends with it.
    const closeFromWithin = Effect.asVoid(Effect.forkIn(close, outer));

    const sinceLast = Effect.zipWith(
      Clock.currentTimeMillis,
      Ref.get(lastEndedAt),
      (now, last) => Duration.millis(Math.max(0, now - last)),
    );
    const endedNow = Effect.flatMap(Clock.currentTimeMillis, (now) =>
      Ref.set(lastEndedAt, now),
    );

    const hold = (ended: Effect.Effect<void>): Effect.Effect<void> =>
      Effect.gen(function* () {
        open += 1;
        yield* idle.close;
        yield* busy.open;
        yield* ended.pipe(
          Effect.andThen(endedNow),
          Effect.andThen(
            Effect.suspend(() => {
              open -= 1;
              return open === 0
                ? Effect.andThen(busy.close, idle.open)
                : Effect.void;
            }),
          ),
          Effect.forkIn(outer),
        );
      });

    // A client that ends its process without ending its MCP session sends nothing more, so one that
    // nothing has held open for long is closed, as if it had ended it.
    const watchIdle = Effect.gen(function* () {
      for (;;) {
        yield* idle.await;
        const isOver = yield* Effect.raceFirst(
          Effect.as(sandbox.sleep(keeping.idle), true),
          Effect.as(Effect.raceFirst(busy.await, startedAgain.await), false),
        );
        if (isOver && open === 0) {
          yield* closeFromWithin;
          return;
        }
      }
    });

    const watchStreams = Effect.gen(function* () {
      for (;;) {
        yield* streaming.await;
        yield* Effect.raceFirst(sandbox.sleep(keeping.ping), streamless.await);
        const answers =
          streams === 0 ||
          (yield* Effect.raceFirst(
            Effect.as(Effect.raceFirst(client.ping, streamEnded.await), true),
            Effect.as(sandbox.sleep(keeping.ping), false),
          ));
        if (!answers) {
          yield* report(
            `MCP HTTP client session ${id} answered no ping on its open stream within ${Duration.toMillis(keeping.ping)} ms: it is closed, and its controller leases with it`,
          );
          yield* closeFromWithin;
          return;
        }
      }
    });
    yield* Effect.forkIn(watchIdle, scope);
    yield* Effect.forkIn(watchStreams, scope);
    yield* Effect.forkIn(Effect.andThen(client.closed, closeFromWithin), scope);

    return {
      session,
      tell,
      hold,
      holdStream: (ended) =>
        Effect.gen(function* () {
          streams += 1;
          yield* streamless.close;
          yield* streaming.open;
          yield* ended.pipe(
            Effect.andThen(
              Effect.suspend(() => {
                streams -= 1;
                return streams === 0
                  ? Effect.andThen(streaming.close, streamless.open)
                  : Effect.void;
              }),
            ),
            Effect.andThen(streamEnded.release),
            Effect.forkIn(outer),
          );
          yield* hold(ended);
        }),
      // A saved server's clients keep what time they had, which begins again once it runs on.
      isLive: Effect.gen(function* () {
        return (
          open > 0 ||
          (yield* sandbox.isSaved) ||
          Duration.isLessThan(yield* sinceLast, COMES_BACK_WITHIN)
        );
      }),
      returnsWithin: Effect.gen(function* () {
        if (open > 0) {
          return Duration.zero;
        }
        return (yield* sandbox.isSaved)
          ? COMES_BACK_WITHIN
          : Duration.subtract(COMES_BACK_WITHIN, yield* sinceLast);
      }),
      startAgain: Effect.suspend(() =>
        open > 0 ? Effect.void : Effect.andThen(endedNow, startedAgain.release),
      ),
      close,
    };
  });
