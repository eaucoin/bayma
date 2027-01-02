/** Whatever is done to a session, and in whatever order, what becomes of it is in order. */
import { isPending } from "@bayma/model";
import { always, expect, slow } from "@bayma/testing";
import { Effect, FiberSet, Option, Schema } from "effect";

import {
  ACTOR,
  commits,
  makeWorld,
  opened,
  over,
  rests,
  type Server,
  serve,
  settled,
  turn,
  type World,
} from "@bayma/sessions/testing";

const Deed = Schema.Literals([
  "submit",
  "say",
  "end",
  "end without a checkpoint",
  "end the runtime",
  "kill the runtime",
  "interrupt",
  "interrupt by starting again",
  "save",
  "resume",
  "wait",
  "wait long",
  "stop the server",
  "kill the server",
]);

/** Does `deed`, which may be refused as the session then is: the server that is there after. */
const done = Effect.fnUntraced(function* (
  server: Server,
  world: World,
  sessionId: string,
  deed: typeof Deed.Type,
  asking: FiberSet.FiberSet,
) {
  const { language } = world;
  /** Asks, and waits for no answer, which may be that it is refused. */
  const ask = <A, E>(work: Effect.Effect<A, E>) =>
    Effect.asVoid(FiberSet.run(asking, Effect.exit(work)));
  const again = Effect.gen(function* () {
    yield* server.killed;
    const next = yield* serve(world);
    yield* next.attach(sessionId, ACTOR, "controller");
    return next;
  });
  switch (deed) {
    case "submit":
      yield* ask(server.submit(sessionId, ACTOR, "1"));
      return server;
    case "say":
      yield* language.says(sessionId, { kind: "stdout", text: "." });
      return server;
    case "end":
      yield* language.ends(sessionId, commits(1));
      return server;
    case "end without a checkpoint":
      yield* language.ends(sessionId);
      return server;
    case "end the runtime":
      yield* language.dies(sessionId);
      return server;
    case "kill the runtime":
      yield* language.dies(
        sessionId,
        "killed",
        Option.some({ limit: Option.none() }),
      );
      return server;
    case "interrupt":
      language.interrupts = "soft";
      yield* ask(server.interrupt(sessionId, ACTOR));
      return server;
    case "interrupt by starting again":
      language.interrupts = "recycle";
      yield* ask(server.interrupt(sessionId, ACTOR));
      return server;
    case "save":
      yield* server.sandbox.save;
      return server;
    case "resume":
      yield* server.sandbox.resume;
      return server;
    case "wait":
      yield* turn;
      return server;
    case "wait long":
      yield* settled;
      return server;
    case "stop the server":
      // A server that is saved stops once it runs on.
      yield* server.sandbox.resume;
      yield* server.shutdown;
      return yield* again;
    case "kill the server":
      return yield* again;
    default:
      return deed satisfies never;
  }
});

slow(
  "a session runs each of its execs once, ends what it starts, and can be read back, whatever is done to it",
  "many servers run one after another",
  always(
    Schema.Array(Deed).check(Schema.isMaxLength(25)),
    (deeds) =>
      Effect.scoped(
        Effect.gen(function* () {
          const world = yield* makeWorld();
          const { language } = world;
          const asking = yield* FiberSet.make();
          let server = yield* serve(world);
          const sessionId = yield* opened(server, {
            durabilityMode: "checkpointed",
          });
          for (const deed of deeds) {
            server = yield* done(server, world, sessionId, deed, asking);
          }

          // Whatever it is to run yet runs to its end, unless the session is quarantined.
          language.answers = Option.some([commits(2)]);
          yield* server.sandbox.resume;
          yield* FiberSet.awaitEmpty(asking);
          yield* language.ends(sessionId, commits(2));
          for (const { execId } of yield* server.execs(sessionId)) {
            yield* over(server, sessionId, execId);
          }
          yield* rests(server, world, sessionId);

          const finished = world.told.flatMap(({ event }) =>
            event.type === "exec/finished" ? [event.execId] : [],
          );
          expect(finished).toEqual([...new Set(finished)]);
          const { status } = yield* server.detail(sessionId);
          expect(["live_idle", "quarantined", "suspended"]).toContain(status);
          expect(language.started.filter(({ ended }) => !ended)).toHaveLength(
            status === "live_idle" ? 1 : 0,
          );

          const execs = yield* server.execs(sessionId);
          expect(execs.some(isPending)).toBe(false);
          yield* server.shutdown;
          expect(language.started.every(({ ended }) => ended)).toBe(true);
          yield* server.killed;
          const next = yield* serve(world);
          expect(yield* next.execs(sessionId)).toEqual(execs);
          const { quarantineReason = "" } = yield* next.detail(sessionId);
          expect(quarantineReason).not.toContain("unreadable");
        }),
      ),
    { runs: 150 },
  ),
);
