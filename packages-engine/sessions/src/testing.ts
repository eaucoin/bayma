/** A server's sessions, in a state directory of a test's own, whose runtimes do what the test says. */
import { Operator } from "@bayma/core/operator";
import { Criu, type PidCounter } from "@bayma/criu";
import {
  type Envelope,
  isPending,
  JSON_CODEC,
  type RuntimeId,
  type SessionEvent,
  type SessionStatus,
} from "@bayma/model";
import {
  Catalog,
  Disk,
  DiskFailed,
  StateDirectory,
  stores,
} from "@bayma/persistence";
import { layer as sandboxLayer, Sandbox } from "@bayma/sandbox";
import { expect } from "@bayma/testing";
import {
  type Cause,
  Clock,
  Data,
  Duration,
  Effect,
  Exit,
  FileSystem,
  Layer,
  Option,
  PlatformError,
  Queue,
  Scope,
  Stream,
} from "effect";

import {
  Clients,
  type Creating,
  HostMemory,
  make,
  Measures,
  RuntimeFailed,
  RuntimeLost,
  Runtimes,
  type Sessions,
  type SessionRuntime,
  type Settings,
} from "./index.ts";

/** What a test waited for did not come about. */
class NeverSo extends Data.TaggedError("NeverSo")<{ readonly what: string }> {
  override get message(): string {
    return `it never was so that ${this.what}`;
  }
}

/** A turn of the event loop. */
export const turn: Effect.Effect<void> = Effect.callback<void>((resume) => {
  setImmediate(() => {
    resume(Effect.void);
  });
});

/** How long something may take to come about, and how long nothing does where nothing is to. */
const COMES_WITHIN_MILLIS = 5000;
const STAYS_MILLIS = 8;

// A test may turn its clock by hand, which says nothing of how long the machine took.
const wallMillis = (): number => Bun.nanoseconds() / 1_000_000;

/** Waits, a turn of the event loop at a time, until it is so, for which see `look`, that `what`. */
const awaited = <E, R>(what: string, look: Effect.Effect<boolean, E, R>) =>
  Effect.gen(function* () {
    const from = wallMillis();
    while (!(yield* look)) {
      if (wallMillis() - from > COMES_WITHIN_MILLIS) {
        return yield* Effect.die(new NeverSo({ what }));
      }
      yield* turn;
    }
    return undefined;
  });

export const until = (what: string, so: () => boolean) =>
  awaited(what, Effect.sync(so));

/** Lets what is under way go on for a while: what is not to come about has not by then. */
export const settled: Effect.Effect<void> = Effect.suspend(() => {
  const from = wallMillis();
  return Effect.repeat(turn, {
    until: () => wallMillis() - from > STAYS_MILLIS,
  });
});

/** A runtime that a fake language started. */
export interface Started {
  readonly sessionId: string;
  readonly pid: number;
  readonly restored: boolean;
  /** The execs it was written, whose code each is. */
  readonly written: Array<string>;
  readonly output: Queue.Queue<Uint8Array, Cause.Done | RuntimeLost>;
  ended: boolean;
}

/** What an exec says to commit `value` as its session's checkpoint. */
export const commits = (
  value: unknown,
  runtimeId: string = "bun",
): Envelope => ({
  kind: "checkpoint",
  checkpoint: { runtimeId, ...JSON_CODEC, inlineJson: value },
});

const failing = (why: () => Option.Option<string>) =>
  Effect.suspend(() =>
    Option.match(why(), {
      onNone: () => Effect.void,
      onSome: (reason) => Effect.fail(new RuntimeFailed({ reason })),
    }),
  );

/** What a restored runtime is asked, which it answers by itself. */
const PROBE = "probe";

/** A language whose runtimes do as the test says, by what this gives. */
export const makeLanguage = Effect.fnUntraced(function* (
  runtimeId: RuntimeId = "bun",
  more: Partial<SessionRuntime> = {},
) {
  const fs = yield* FileSystem.FileSystem;
  const started: Array<Started> = [];
  /** What each line it prints says. */
  const lines = new Map<
    string,
    { readonly done: boolean; readonly envelopes: ReadonlyArray<Envelope> }
  >();
  const fails = {
    start: Option.none<string>(),
    restore: Option.none<string>(),
    write: Option.none<string>(),
    interrupt: Option.none<string>(),
    terminate: Option.none<string>(),
    snapshot: Option.none<string>(),
    collect: Option.none<string>(),
  };
  const controls = {
    fails,
    /** How an interrupt goes. */
    interrupts: "soft" as "recycle" | "soft",
    /** What is done as one is interrupted, before it is. */
    interrupting: Effect.void,
    /** What is waited for before one is written an exec. */
    writing: Effect.void,
    /** What is waited for before one starts. */
    starting: Effect.void,
    unsnapshottable: Option.none<{ readonly told: Option.Option<string> }>(),
    unrestorable: Option.none<{
      readonly reason: string;
      readonly elsewhere: boolean;
    }>(),
    probe: Option.none<string>(),
    /** The sessions whose runtimes collected their garbage, where they can. */
    collects: Option.none<Array<string>>(),
    /** What it commits as each exec it is written ends at once, where it does. */
    answers: Option.none<ReadonlyArray<Envelope>>(),
  };
  const print = (
    { output }: Started,
    envelopes: ReadonlyArray<Envelope>,
    done: boolean,
  ) => {
    const line = `line ${lines.size}\n`;
    lines.set(line, { done, envelopes });
    return Effect.asVoid(Queue.offer(output, new TextEncoder().encode(line)));
  };
  const host = (sessionId: string, restored: boolean) =>
    Effect.gen(function* () {
      const output = yield* Queue.unbounded<
        Uint8Array,
        Cause.Done | RuntimeLost
      >();
      const each: Started = {
        sessionId,
        pid: 1000 + started.length,
        restored,
        written: [],
        output,
        ended: false,
      };
      started.push(each);
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          each.ended = true;
        }),
      );
      return {
        pid: each.pid,
        output: Stream.fromQueue(output),
        write: (text: string) =>
          Effect.andThen(
            Effect.andThen(
              Effect.suspend(() => controls.writing),
              failing(() => fails.write),
            ),
            Effect.suspend(() => {
              if (text === PROBE) {
                return print(each, [], true);
              }
              each.written.push(text);
              return Option.match(controls.answers, {
                onNone: () => Effect.void,
                onSome: (envelopes) => print(each, envelopes, true),
              });
            }),
          ),
        isGone: Effect.sync(() => each.ended),
        interrupt: Effect.andThen(
          Effect.suspend(() => controls.interrupting),
          Effect.andThen(
            failing(() => fails.interrupt),
            Effect.sync(() => controls.interrupts),
          ),
        ),
        terminate: Effect.andThen(
          failing(() => fails.terminate),
          Effect.sync(() => {
            each.ended = true;
          }),
        ),
        snapshot: (directory: string) =>
          Effect.gen(function* () {
            yield* failing(() => fails.snapshot);
            yield* fs.makeDirectory(directory, { recursive: true });
            each.ended = true;
            return {
              pid: each.pid,
              maxPid: each.pid + 42,
              stdio: ["pipe:[1]", "pipe:[2]", "pipe:[3]"],
              stdioFds: [0, 1, 2],
              bootId: "boot",
              baymaVersion: "0.0.0",
              createdAtMs: yield* Clock.currentTimeMillis,
            } as const;
          }).pipe(
            Effect.mapError(
              ({ message }) => new RuntimeFailed({ reason: message }),
            ),
          ),
        collectGarbage: Option.map(
          controls.collects,
          (collected) => () =>
            Effect.andThen(
              failing(() => fails.collect),
              Effect.sync(() => void collected.push(sessionId)),
            ),
        ),
      };
    });
  const runtime: SessionRuntime = {
    runtimeId,
    keepsOfEachCell: Option.none(),
    checkpointCodecs: [JSON_CODEC],
    start: ({ sessionId }) =>
      Effect.andThen(
        Effect.andThen(
          Effect.suspend(() => controls.starting),
          failing(() => fails.start),
        ),
        host(sessionId, false),
      ),
    restore: ({ sessionId }) =>
      Effect.andThen(
        failing(() => fails.restore),
        host(sessionId, true),
      ),
    unsnapshottable: Effect.sync(() => controls.unsnapshottable),
    unrestorable: () => Effect.sync(() => controls.unrestorable),
    prepare: ({ code }) =>
      Effect.succeed({
        input: code,
        hear: (text) => lines.get(text) ?? { done: false, envelopes: [] },
      }),
    probe: { code: PROBE, wrong: () => controls.probe },
    leftBehind: () => Effect.succeed([]),
    ...more,
  };
  /** The runtime `sessionId` had last. */
  const last = (sessionId: string): Started => {
    const found = started.findLast((each) => each.sessionId === sessionId);
    if (found === undefined) {
      expect.unreachable(`${sessionId} had no runtime`);
    }
    return found;
  };
  return Object.assign(controls, {
    runtime,
    started,
    last,
    /** Waits until the session's runtime was written `count` execs. */
    written: (sessionId: string, count = 1) =>
      until(`${sessionId}'s runtime was written ${count} execs`, () => {
        const found = started.findLast((each) => each.sessionId === sessionId);
        return (found?.written.length ?? 0) >= count;
      }),
    /** Waits until so many of its runtimes were started, of every session. */
    startedTimes: (count: number) =>
      until(`${count} runtimes were started`, () => started.length >= count),
    /** Waits until the runtime a session had last has ended. */
    ended: (sessionId: string) =>
      until(`${sessionId}'s runtime ended`, () => last(sessionId).ended),
    /** The exec it runs says `envelopes`. */
    says: (sessionId: string, ...envelopes: ReadonlyArray<Envelope>) =>
      Effect.suspend(() => print(last(sessionId), envelopes, false)),
    /** It prints `bytes`, which say nothing. */
    prints: (sessionId: string, bytes: Uint8Array) =>
      Effect.suspend(() => Queue.offer(last(sessionId).output, bytes)),
    /** The exec it runs says `envelopes`, and is over. */
    ends: (sessionId: string, ...envelopes: ReadonlyArray<Envelope>) =>
      Effect.suspend(() => print(last(sessionId), envelopes, true)),
    /** It is no more, as `reason` says, killed by the kernel for its memory where `kill` says so. */
    dies: (
      sessionId: string,
      reason = "exited with code 1",
      kill: RuntimeLost["kill"] = Option.none(),
    ) =>
      Effect.suspend(() => {
        const each = last(sessionId);
        each.ended = true;
        return Effect.asVoid(
          Queue.fail(each.output, new RuntimeLost({ reason, kill })),
        );
      }),
  });
});

export type Language = Effect.Success<ReturnType<typeof makeLanguage>>;

/** What happened to a session, and whom it was told. */
export interface Told {
  readonly actorIds: ReadonlyArray<string>;
  readonly event: SessionEvent;
  /** How often the generation had moved on by then. */
  readonly moves: number;
}

/** The world a test's servers run in, one after another: what is so of it, and what it heard. */
export const makeWorld = Effect.fnUntraced(function* (
  language?: Language,
  ...languages: ReadonlyArray<Language>
) {
  const fs = yield* FileSystem.FileSystem;
  const directory = yield* fs.makeTempDirectoryScoped();
  const first = language ?? (yield* makeLanguage());
  return {
    directory,
    language: first,
    languages: [first, ...languages],
    told: new Array<Told>(),
    /** How often the state directory's generation moved on. */
    moves: 0,
    /** What the operator was told. */
    said: new Array<string>(),
    measured: new Array<Readonly<Record<string, number | string>>>(),
    /** What is waited for as a session is kept, before its entry is. */
    keeping: Effect.void,
    /** What each of these fails with, where it does. */
    fails: {
      catalogWrite: Option.none<string>(),
      catalogRemove: Option.none<string>(),
      disk: Option.none<string>(),
    },
    /** The actors whose clients are gone, and how long one that lost its connections may take to return. */
    gone: new Set<string>(),
    returning: new Map<string, Duration.Duration>(),
    /** What each pid holds: nothing that can be told of one not here. */
    holding: new Map<number, number>(),
    pids: Option.some<PidCounter>({ last: 10, max: 4_194_304 }),
    advanced: new Array<{
      readonly past: number;
      readonly wrapping: boolean;
    }>(),
  };
});

export type World = Effect.Success<ReturnType<typeof makeWorld>>;

/** What a server is told, unless a test tells it otherwise. */
const SETTINGS: Settings = {
  maxSessions: 8,
  warnUsagePercent: 75,
  cols: 80,
  rows: 24,
  memoryBudget: {},
  checkpointReuse: false,
};

const unasked = Effect.die(new Error("no test asks this"));

const broken = (why: () => Option.Option<string>, method: string) =>
  Effect.suspend(() =>
    Option.match(why(), {
      onNone: () => Effect.void,
      onSome: (description) =>
        Effect.fail(
          PlatformError.systemError({
            _tag: "Unknown",
            module: "FileSystem",
            method,
            description,
          }),
        ),
    }),
  );

const given = (world: World) => {
  const unsteady = Layer.effect(
    Catalog,
    Effect.map(Catalog, (catalog) => ({
      ...catalog,
      write: (entry: Parameters<typeof catalog.write>[0]) =>
        Effect.andThen(
          Effect.andThen(
            Effect.suspend(() => world.keeping),
            broken(() => world.fails.catalogWrite, "writeFile"),
          ),
          catalog.write(entry),
        ),
      remove: (sessionId: string) =>
        Effect.andThen(
          broken(() => world.fails.catalogRemove, "remove"),
          catalog.remove(sessionId),
        ),
    })),
  );
  // It is the same disk, but for what it costs to wait for it: that is its own tests' to show.
  const disk = Layer.effect(
    Disk,
    Effect.map(FileSystem.FileSystem, (fs) =>
      Disk.of({
        write: (file, bytes, made = false) =>
          Option.match(world.fails.disk, {
            onSome: (reason) =>
              Effect.fail(new DiskFailed({ code: "EIO", reason })),
            onNone: () =>
              fs.writeFile(file, bytes, { flag: made ? "wx" : "r+" }).pipe(
                Effect.mapError(
                  ({ message }) =>
                    new DiskFailed({ code: "", reason: message }),
                ),
                Effect.andThen(
                  Effect.sync(() => {
                    world.moves += 1;
                  }),
                ),
              ),
          }),
        syncFile: () => Effect.void,
        syncDirectory: () => Effect.void,
      }),
    ),
  );
  return Layer.mergeAll(
    unsteady.pipe(
      Layer.provideMerge(stores),
      Layer.provide(disk),
      Layer.provideMerge(
        Layer.succeed(StateDirectory, { directory: world.directory, lock: "" }),
      ),
    ),
    sandboxLayer,
    Layer.succeed(
      Runtimes,
      new Map(
        world.languages.map(({ runtime }) => [runtime.runtimeId, runtime]),
      ),
    ),
    Layer.succeed(HostMemory, {
      heldBy: (pid) =>
        Effect.sync(() => Option.fromUndefinedOr(world.holding.get(pid))),
    }),
    Layer.succeed(Clients, {
      tell: (actorIds, event) =>
        Effect.sync(
          () => void world.told.push({ actorIds, event, moves: world.moves }),
        ),
      isLive: (actorId) => Effect.sync(() => !world.gone.has(actorId)),
      returnsWithin: (actorId) =>
        Effect.sync(() => world.returning.get(actorId) ?? Duration.zero),
    }),
    Layer.succeed(Measures, {
      happened: () => Effect.void,
      took: (what, seconds, { sessionId }, labels) =>
        Effect.sync(
          () =>
            void world.measured.push({ what, seconds, sessionId, ...labels }),
        ),
      restored: (outcome) =>
        Effect.sync(
          () => void world.measured.push({ what: "restore", outcome }),
        ),
    }),
    Layer.succeed(Criu, {
      dump: () => unasked,
      restoring: () => unasked,
      restoredPid: () => unasked,
      restoreFailure: () => unasked,
      counter: Effect.sync(() => world.pids),
      advancePast: (past, { wrapping = false } = {}) =>
        Effect.sync(() => void world.advanced.push({ past, wrapping })),
      bootId: unasked,
      unavailable: unasked,
    }),
  ).pipe(
    Layer.provideMerge(
      Layer.succeed(Operator, {
        tell: (line) => Effect.sync(() => void world.said.push(line)),
      }),
    ),
  );
};

/** A server in `world`, which runs until it is killed, or the test ends. */
export const serve = Effect.fnUntraced(function* (
  world: World,
  settings: Partial<Settings> = {},
) {
  const scope = yield* Scope.fork(yield* Effect.scope);
  return yield* Effect.gen(function* () {
    const sessions = yield* make({ ...SETTINGS, ...settings });
    yield* sessions.load;
    return {
      ...sessions,
      sandbox: yield* Sandbox,
      /** It ends as a process does that is killed, without a word. */
      killed: Scope.close(scope, Exit.void),
    };
  }).pipe(Effect.provide(given(world), { local: true }), Scope.provide(scope));
});

export type Server = Effect.Success<ReturnType<typeof serve>>;

/** The actor that asks, unless another does. */
export const ACTOR = "actor_1";

/** The id of a new session on `server`, which `ACTOR` controls. */
export const opened = (
  { create }: Pick<Sessions["Service"], "create">,
  more: Partial<Creating> = {},
) =>
  Effect.map(
    create({
      actorId: ACTOR,
      title: "a session",
      cwd: "/",
      role: "controller",
      runtimeId: "bun",
      durabilityMode: "ephemeral",
      ...more,
    }),
    ({ sessionId }) => sessionId,
  );

/** Has `sessionId` run `code`, which the test ends: once its runtime was written it. */
export const begun = Effect.fnUntraced(function* (
  server: Server,
  { language }: World,
  sessionId: string,
  code: string = "code",
) {
  const before = language.started.findLast(
    (each) => each.sessionId === sessionId && !each.ended,
  );
  const count = before?.written.length ?? 0;
  const { execId } = yield* server.submit(sessionId, ACTOR, code);
  yield* language.written(sessionId, count + 1);
  return execId;
});

/** What came of `execId`, once it has ended. */
export const over = (server: Server, sessionId: string, execId: string) =>
  Effect.gen(function* () {
    const exec = server.exec(sessionId, execId);
    yield* awaited(
      `${execId} ended`,
      Effect.map(exec, (each) => !isPending(each)),
    );
    return yield* exec;
  });

/** Waits for a session to be `status`, and gives what it then is. */
export const becomes = (
  server: Server,
  sessionId: string,
  status: SessionStatus,
) =>
  Effect.gen(function* () {
    const detail = server.detail(sessionId);
    yield* awaited(
      `${sessionId} was ${status}`,
      Effect.map(detail, (each) => each.status === status),
    );
    return yield* detail;
  });

/** Waits for a session to have nothing under way. */
export const rests = (server: Server, { language }: World, sessionId: string) =>
  awaited(
    `${sessionId} was at rest`,
    Effect.map(
      server.detail(sessionId),
      ({ status }) =>
        status !== "recovering" &&
        status !== "live_busy" &&
        language.last(sessionId).ended === (status !== "live_idle"),
    ),
  );

/** Has `sessionId` run an exec that says `envelopes`, and what came of it. */
export const ran = Effect.fnUntraced(function* (
  server: Server,
  world: World,
  sessionId: string,
  ...envelopes: ReadonlyArray<Envelope>
) {
  const execId = yield* begun(server, world, sessionId);
  yield* world.language.ends(sessionId, ...envelopes);
  return yield* over(server, sessionId, execId);
});

/** What `asked` fails with, as whoever asked is told. */
export const refusal = <A, E extends { readonly message: string }, R>(
  asked: Effect.Effect<A, E, R>,
) => Effect.map(Effect.flip(asked), ({ message }) => message);

/** The kinds of what was told, in order. */
export const kinds = ({ told }: World): ReadonlyArray<SessionEvent["type"]> =>
  told.map(({ event }) => event.type);

/** What the operator was told, whichever sessions it was of. */
export const said = (world: World): ReadonlyArray<string> =>
  world.said.map((line) => line.replaceAll(/sess_[0-9a-f]+/gu, "sess_…"));
