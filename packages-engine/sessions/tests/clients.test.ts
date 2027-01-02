/** Who may do what with a session, and how many there may be. */
import { expect, live } from "@bayma/testing";
import { Duration, Effect, Result } from "effect";

import {
  ACTOR,
  begun,
  kinds,
  makeWorld,
  opened,
  ran,
  refusal,
  serve,
  settled,
} from "@bayma/sessions/testing";

live(
  "one actor controls a session, others observe it, and each is told of it until it leaves",
  Effect.gen(function* () {
    const world = yield* makeWorld();
    const server = yield* serve(world);
    const sessionId = yield* opened(server);
    expect(yield* refusal(server.attach(sessionId, "b", "controller"))).toBe(
      "controller lease already held",
    );
    expect(yield* refusal(server.attach(sessionId, ACTOR, "observer"))).toBe(
      "controller actor cannot also attach as an observer",
    );
    expect(yield* server.attach(sessionId, "b", "observer")).toMatchObject({
      controllerActorId: ACTOR,
      observerActorIds: ["b"],
    });
    for (const asked of [
      Effect.asVoid(server.submit(sessionId, "b", "1")),
      server.interrupt(sessionId, "b"),
      server.resize(sessionId, "b", 1, 1),
      server.close(sessionId, "b"),
    ]) {
      expect(
        yield* refusal(
          Effect.asVoid<unknown, { readonly message: string }, never>(asked),
        ),
      ).toBe("write action requires controller lease");
    }
    world.told.length = 0;
    yield* ran(server, world, sessionId);
    expect(world.told.map(({ actorIds }) => actorIds)).toEqual(
      world.told.map(() => [ACTOR, "b"]),
    );
    world.told.length = 0;
    yield* server.detach(sessionId, ACTOR);
    yield* server.releaseActor("b");
    yield* server.releaseActor("stranger");
    expect(kinds(world)).toEqual([
      "session/controllerChanged",
      "session/actorLeft",
    ]);
    expect(yield* server.attach(sessionId, "b", "controller")).toMatchObject({
      controllerActorId: "b",
      observerActorIds: [],
    });
  }),
);

live(
  "a session whose controller's client is gone may be taken over",
  Effect.gen(function* () {
    const world = yield* makeWorld();
    const server = yield* serve(world);
    const sessionId = yield* opened(server);
    world.gone.add(ACTOR);
    expect(yield* server.attach(sessionId, "b", "controller")).toMatchObject({
      controllerActorId: "b",
    });
  }),
);

live(
  "one whose controller may yet come back is waited for, and is taken over only where it does not",
  Effect.gen(function* () {
    const world = yield* makeWorld();
    const server = yield* serve(world);
    const sessionId = yield* opened(server);
    world.returning.set(ACTOR, Duration.millis(5));
    expect(yield* refusal(server.attach(sessionId, "b", "controller"))).toBe(
      "controller lease already held",
    );
    world.gone.add(ACTOR);
    expect(yield* server.attach(sessionId, "b", "controller")).toMatchObject({
      controllerActorId: "b",
    });
  }),
);

live(
  "where there is no room for another session, the first created that waits with nobody to control it goes",
  Effect.gen(function* () {
    const world = yield* makeWorld();
    const server = yield* serve(world, { maxSessions: 2 });
    const first = yield* opened(server);
    const second = yield* opened(server);
    expect(yield* refusal(opened(server))).toBe("session capacity exhausted");
    expect(
      world.told.flatMap(({ event, actorIds }) =>
        event.type === "session/pressureWarning"
          ? [{ ...event, actorIds }]
          : [],
      ),
    ).toMatchObject([
      { actorIds: [ACTOR], liveSessions: 2, maxSessions: 2 },
      { actorIds: [ACTOR], liveSessions: 3, maxSessions: 2 },
    ]);
    yield* begun(server, world, first);
    yield* server.detach(first, ACTOR);
    world.gone.add(ACTOR);
    const third = yield* opened(server);
    expect((yield* server.list).map(({ sessionId }) => sessionId)).toEqual([
      first,
      third,
    ]);
    expect(world.language.last(second).ended).toBe(true);
    const events = yield* server.events(0);
    expect(
      events.flatMap(({ event }) =>
        "sessionId" in event && event.sessionId === second ? [event.type] : [],
      ),
    ).toMatchInlineSnapshot(`
      [
        "session/started",
        "session/actorJoined",
        "session/evictionScheduled",
        "session/closed",
      ]
    `);
  }),
);

live(
  "sessions asked for at once do not overbook the room there is",
  Effect.gen(function* () {
    const world = yield* makeWorld();
    const server = yield* serve(world, { maxSessions: 1 });
    world.language.starting = settled;
    const asked = yield* Effect.all(
      [Effect.result(opened(server)), Effect.result(opened(server))],
      { concurrency: "unbounded" },
    );
    expect(
      asked.flatMap((each) => (Result.isSuccess(each) ? [1] : [])),
    ).toEqual([1]);
    expect(world.language.started).toHaveLength(1);
    expect(yield* server.list).toHaveLength(1);
  }),
);

live(
  "a server that holds its stop takes no session and no exec, and those it has carry on",
  Effect.gen(function* () {
    const world = yield* makeWorld();
    const server = yield* serve(world);
    const sessionId = yield* opened(server);
    const execId = yield* begun(server, world, sessionId);
    yield* server.submit(sessionId, ACTOR, "queued");
    yield* server.holdStop("bayma is being saved");
    expect(yield* refusal(opened(server))).toBe("bayma is being saved");
    expect(yield* refusal(server.submit(sessionId, ACTOR, "1"))).toBe(
      "bayma is being saved",
    );
    yield* world.language.ends(sessionId);
    yield* world.language.written(sessionId, 2);
    expect((yield* server.exec(sessionId, execId)).status).toBe("ok");
    yield* world.language.ends(sessionId);
    yield* server.releaseStop;
    yield* ran(server, world, sessionId);
    expect((yield* server.activity).execsRunning).toBe(0);
  }),
);

live(
  "what is not there is said",
  Effect.gen(function* () {
    const world = yield* makeWorld();
    const server = yield* serve(world);
    const sessionId = yield* opened(server);
    expect(yield* refusal(server.detail("sess_0"))).toBe(
      "unknown session sess_0",
    );
    expect(yield* refusal(server.exec(sessionId, "exec_0"))).toBe(
      "unknown exec exec_0",
    );
    const { execId } = yield* ran(server, world, sessionId);
    expect(yield* refusal(server.image(sessionId, execId, 1))).toBe(
      `exec ${execId} has no image at seq 1`,
    );
    yield* server.resize(sessionId, ACTOR, 100, 40);
    yield* server.close(sessionId, ACTOR);
    expect(yield* refusal(server.submit(sessionId, ACTOR, "1"))).toBe(
      `unknown session ${sessionId}`,
    );
  }),
);
