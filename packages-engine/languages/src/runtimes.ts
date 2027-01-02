/** The runtimes that sessions run, made of the languages they are of. */
import { failureMessage } from "@bayma/core/failure";
import { Operator } from "@bayma/core/operator";
import { BAYMA_VERSION } from "@bayma/core/version";
import { Criu, unrestorable } from "@bayma/criu";
import { type Exec } from "@bayma/model";
import { Payload } from "@bayma/payload";
import { Histories } from "@bayma/persistence";
import {
  type Runtime,
  type RuntimeGone,
  RuntimeHost,
  type RuntimeProfile,
  type Starting,
} from "@bayma/runtime-host";
import {
  type LiveRuntime,
  RuntimeFailed,
  RuntimeLost,
  Runtimes,
  type SessionRuntime,
} from "@bayma/sessions";
import {
  Context,
  Effect,
  Exit,
  FileSystem,
  Layer,
  Option,
  Path,
  Predicate,
  PubSub,
  Queue,
  Scope,
  Stream,
} from "effect";

import { Cache } from "./cache.ts";
import { eventPrefix, hearing } from "./envelopes.ts";
import { execFiles } from "./exec-files.ts";
import { type Around, type Language, type Refusal } from "./language.ts";

/** Where a snapshot's directory keeps the digest of its runtime. */
const DIGEST_FILE = "runtime.sha256";

const ANSWER = "42";

const failed = (error: unknown): RuntimeFailed =>
  new RuntimeFailed({ reason: failureMessage(error) });

const lost = (gone: RuntimeGone): RuntimeLost =>
  new RuntimeLost({
    reason: gone.message,
    kill: Predicate.isTagged(gone, "RuntimeKilledForMemory")
      ? Option.some({ limit: gone.limit })
      : Option.none(),
  });

/** Why what came of a language's probe is not what one that works gives, if it is not. */
export const wrongAnswer = ({
  status,
  messages,
}: {
  readonly status: Exec["status"];
  readonly messages: ReadonlyArray<
    Pick<Exec["messages"][number], "kind" | "text">
  >;
}) => {
  if (status !== "ok") {
    return Option.some(`doctor exec ended with status ${status}`);
  }
  const results = messages.filter(({ kind }) => kind === "result");
  return results.length === 1 && results[0]?.text.trim() === ANSWER
    ? Option.none<string>()
    : Option.some("doctor exec completed without the exact expected result");
};

/** What `runtime` prints from now on, until `listening` ends or it does. */
const heard = Effect.fnUntraced(function* (
  runtime: Runtime,
  listening: Scope.Scope,
) {
  const events = yield* Scope.provide(runtime.events, listening);
  const printed = yield* Queue.unbounded<Uint8Array, RuntimeLost>();
  yield* PubSub.take(events).pipe(
    Effect.flatMap((event) =>
      Predicate.isTagged(event, "Output")
        ? Queue.offer(printed, event.bytes)
        : Queue.fail(printed, lost(event.gone)),
    ),
    Effect.forever,
    Effect.forkIn(listening),
  );
  return Stream.fromQueue(printed);
});

const make = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const paths = yield* Path.Path;
  const host = yield* RuntimeHost;
  const payload = yield* Payload;
  const { tell } = yield* Operator;
  const criu = yield* Effect.serviceOption(Criu);
  // No more than these: what an exec is given ends with the exec's scope, and not with this one.
  const around = Context.pick(
    Cache,
    FileSystem.FileSystem,
    Path.Path,
    Payload,
  )(yield* Effect.context<Around>());
  const filesOf = yield* execFiles((yield* Histories).bundles);

  /** The runtime that `opened` opens, at its prompt, or where it is waited for. */
  const live = Effect.fnUntraced(function* <E extends Error>(
    { sessionId }: Starting,
    opened: Effect.Effect<Runtime, E, Scope.Scope>,
    {
      language,
      prompts,
    }: { readonly language: Language; readonly prompts: boolean },
  ) {
    const runtime = yield* Effect.mapError(opened, failed);
    const listening = yield* Scope.fork(yield* Effect.scope);
    // What ends it is asked for from then on, and is no loss of it.
    const unheard = Scope.close(listening, Exit.void);
    const terminate = Effect.andThen(
      unheard,
      Effect.mapError(runtime.terminate, failed),
    );
    const output = yield* Effect.gen(function* () {
      yield* prompts ? runtime.prompted() : Effect.void;
      return yield* heard(runtime, listening);
    }).pipe(
      Effect.mapError(failed),
      Effect.tapError((error) =>
        Effect.mapError(terminate, (unended) =>
          failed(
            `runtime ${sessionId} failed to start and cleanup was incomplete: ${error.message}; ${unended.message}`,
          ),
        ),
      ),
    );
    return {
      pid: yield* runtime.pid,
      output,
      write: (text) => Effect.mapError(runtime.write(text), failed),
      isGone: runtime.isGone,
      interrupt: runtime.interrupt(),
      terminate,
      snapshot: (directory) =>
        Effect.gen(function* () {
          yield* unheard;
          const snapshot = yield* Effect.mapError(
            runtime.snapshot(directory),
            failed,
          );
          yield* Option.match(payload.digest(language.runtimeId), {
            onNone: () => Effect.void,
            onSome: (digest) =>
              Effect.catch(
                fs.writeFileString(paths.join(directory, DIGEST_FILE), digest),
                // It then restores under this version of bayma alone.
                (error) =>
                  tell(
                    `could not record which runtime the process snapshot in ${directory} is of: ${failureMessage(error)}`,
                  ),
              ),
          });
          return snapshot;
        }),
      collectGarbage:
        language.profile.garbageProbe === undefined
          ? Option.none()
          : Option.some((within) =>
              Effect.mapError(runtime.collectGarbage(within), failed),
            ),
    } satisfies LiveRuntime;
  });

  return (language: Language): SessionRuntime => {
    const { runtimeId, profile, probe } = language;
    const snapshots = profile.snapshots ? criu : Option.none();
    const run: RuntimeProfile<Refusal> = {
      ...profile,
      command: (starting) =>
        Effect.provideContext(profile.command(starting), around),
    };

    /** Whether the snapshot in `directory` is of the runtime as this payload has it. */
    const isOfThis = (directory: string) =>
      Option.match(payload.digest(runtimeId), {
        onNone: () => Effect.succeed(false),
        onSome: (digest) =>
          fs.readFileString(paths.join(directory, DIGEST_FILE)).pipe(
            Effect.map((recorded) => recorded.trim() === digest),
            Effect.orElseSucceed(() => false),
          ),
      });

    return {
      runtimeId,
      keepsOfEachCell: language.keepsOfEachCell,
      checkpointCodecs: language.checkpointCodecs,
      start: (starting) =>
        live(starting, host.start(run, starting), { language, prompts: true }),
      restore: (starting, snapshot, directory) =>
        live(starting, host.restore(run, starting, snapshot, directory), {
          language,
          prompts: false,
        }),
      unsnapshottable: Option.match(snapshots, {
        onNone: () => Effect.succeedSome({ told: Option.none() }),
        onSome: ({ unavailable }) =>
          Effect.map(
            unavailable,
            Option.map((reason) => ({ told: Option.some(reason) })),
          ),
      }),
      unrestorable: (snapshot, directory) =>
        Option.match(snapshots, {
          onNone: () =>
            Effect.succeedSome({
              reason: "this server cannot restore process snapshots",
              elsewhere: false,
            }),
          onSome: (each) =>
            Effect.gen(function* () {
              return unrestorable(snapshot, {
                bootId: yield* each.bootId,
                baymaVersion: BAYMA_VERSION,
                sameRuntime: yield* isOfThis(directory),
              });
            }).pipe(
              Effect.catch(({ message }) =>
                Effect.succeedSome({ reason: message, elsewhere: false }),
              ),
            ),
        }),
      prepare: (running) =>
        Effect.gen(function* () {
          const files = yield* filesOf(running.sessionId, running.execId);
          const prefix = eventPrefix();
          return {
            input: yield* language.submit(running, files, prefix),
            hear: hearing(prefix, language.prompts),
          };
        }).pipe(Effect.provideContext(around), Effect.mapError(failed)),
      probe: { code: probe, wrong: wrongAnswer },
      leftBehind: (scratchDir, pid) =>
        language.leftBehind === undefined
          ? Effect.succeed([])
          : Effect.provideContext(language.leftBehind(scratchDir, pid), around),
    };
  };
});

/** The runtimes of `languages`, in their order. */
export const layer = (languages: ReadonlyArray<Language>) =>
  Layer.effect(
    Runtimes,
    Effect.map(
      make,
      (runtimeOf) =>
        new Map(languages.map((each) => [each.runtimeId, runtimeOf(each)])),
    ),
  );
