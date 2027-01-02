/** How a session's runtime runs an exec, and what is heard of it meanwhile. */
import {
  type Checkpoint,
  ended,
  type Envelope,
  type Exec,
  incompatible,
  type RuntimeId,
  started,
  isPending,
} from "@bayma/model";
import {
  Checkpoints,
  type Committed,
  Generation,
  Histories,
} from "@bayma/persistence";
import { Sandbox } from "@bayma/sandbox";
import {
  Array as Arr,
  Clock,
  Deferred,
  Duration,
  Effect,
  FileSystem,
  Latch,
  Option,
  Result,
  Stream,
} from "effect";

import { committing } from "./checkpointing.ts";
import { SessionFailed } from "./errors.ts";
import { type Ledger } from "./ledger.ts";
import {
  heard,
  imageFormat,
  imageRefusal,
  notShown,
  type Output,
  outputOf,
  shown,
} from "./output.ts";
import {
  type LiveRuntime,
  type Prepared,
  type SessionRuntime,
} from "./runtime.ts";
import {
  attributesOf,
  isRunning,
  type Live,
  release,
  type Running,
  type Session,
} from "./session.ts";
import {
  actorsOf,
  andThen,
  began,
  committed,
  finished,
  idle,
  notCommitted,
  quarantined,
  said,
} from "./state.ts";

/** The most of what a runtime prints that is told at once. */
const PIECE_BYTES = 64 * 1024;
/** How long a runtime restored from a process snapshot has to answer a probe. */
const PROBE_TIMEOUT = Duration.seconds(30);

/** What the clients of a session that is saved are told only once it runs on. */
type Done = "done" | "saved";

/** What came of giving a runtime an exec: it may have been interrupted before, or be given no more. */
type Given = "begun" | "interrupted" | "refused";

/** `bytes`, as they are told. */
const pieces = (bytes: Uint8Array): ReadonlyArray<Uint8Array> =>
  Array.from({ length: Math.ceil(bytes.length / PIECE_BYTES) }, (_, index) =>
    bytes.subarray(index * PIECE_BYTES, (index + 1) * PIECE_BYTES),
  );

/** `reason`, and that it could not be kept, where it could not. */
export const because = (
  reason: string,
  unkept: Option.Option<string>,
): string =>
  Option.match(unkept, {
    onNone: () => reason,
    onSome: (why) => `${reason}\nquarantine persistence failed: ${why}`,
  });

const runningOf = (prepared: Prepared, exec: Exec) =>
  Effect.map(Deferred.make<void>(), (over): Running => ({
    prepared,
    decoder: new TextDecoder(),
    given: Latch.makeUnsafe(),
    over,
    output: outputOf(exec),
    pieces: 0,
    interrupting: false,
  }));

export const makeExecs = Effect.fnUntraced(function* (
  ledger: Ledger,
  checkpointReuse: boolean,
) {
  const fs = yield* FileSystem.FileSystem;
  const generation = yield* Generation;
  const histories = yield* Histories;
  const checkpoints = yield* Checkpoints;
  const sandbox = yield* Sandbox;

  /** What `session` committed last, which its runtime can restore: nothing where it never did. */
  const checkpointOf = Effect.fnUntraced(function* (
    session: Session,
    runtime: SessionRuntime,
  ) {
    const { sessionId, state } = session;
    const failed = (reason: string) => new SessionFailed({ sessionId, reason });
    const found = yield* checkpoints
      .read(sessionId)
      .pipe(Effect.mapError(({ message }) => failed(message)));
    if (Option.isNone(found) && Option.isSome(state.checkpoint)) {
      return yield* failed("checkpoint is missing");
    }
    yield* Option.match(
      Option.flatMap(found, ({ manifest }) =>
        incompatible(manifest, runtime.runtimeId, runtime.checkpointCodecs),
      ),
      {
        onNone: () => Effect.void,
        onSome: (reason) => Effect.fail(failed(reason)),
      },
    );
    return found;
  });

  /** What `runtime` is to be written for `exec`, and hears of it. */
  const prepare = (
    session: Session,
    runtime: SessionRuntime,
    exec: Exec,
    checkpoint: Option.Option<Committed>,
  ) =>
    runtime.prepare({
      sessionId: session.sessionId,
      execId: exec.execId,
      code: exec.code,
      durabilityMode: session.state.durabilityMode,
      checkpoint,
      checkpointReuse,
    });

  /** `output`, with the image in `file` shown, a copy of it kept first, where one may be. */
  const showing = Effect.fnUntraced(function* (
    session: Session,
    output: Output,
    file: string,
  ) {
    const atMs = yield* Clock.currentTimeMillis;
    const found = yield* Effect.result(
      Effect.gen(function* () {
        const { size } = yield* fs.stat(file);
        const refusal = imageRefusal(output, Number(size));
        return yield* Option.match(refusal, {
          onNone: () => fs.readFile(file),
          onSome: (reason) => Effect.fail({ message: reason }),
        });
      }),
    );
    if (Result.isFailure(found)) {
      return notShown(output, found.failure.message, atMs);
    }
    const bytes = found.success;
    const format = imageFormat(bytes);
    if (Option.isNone(format)) {
      return notShown(
        output,
        "it is not a PNG, JPEG, GIF, or WebP image",
        atMs,
      );
    }
    const next = shown(output, format.value, bytes.length, atMs);
    // The exec's history names it, so it is of the session's state, before which the generation moves.
    yield* generation.move;
    for (const { messageId } of next.exec.messages.slice(-1)) {
      yield* histories.writeImage(session.sessionId, messageId, bytes);
    }
    return next;
  });

  const taken = (
    session: Session,
    runtimeId: RuntimeId,
    from: Output,
    envelopes: ReadonlyArray<Envelope>,
  ) =>
    Effect.gen(function* () {
      let output = from;
      for (const envelope of envelopes) {
        output =
          envelope.kind === "image"
            ? yield* showing(session, output, envelope.payloadPath)
            : heard(
                output,
                envelope,
                runtimeId,
                yield* Clock.currentTimeMillis,
              );
      }
      return output;
    });

  /**
   * What the exec that `live` runs said in `bytes`, and whether it is over. Something else may have
   * ended it while this waited for its turn: what it said then is heard no more.
   */
  const hear = (
    session: Session,
    { runtimeId }: SessionRuntime,
    live: Live,
    running: Running,
    bytes: Uint8Array,
  ) =>
    ledger.exclusively(
      Effect.gen(function* () {
        if (!isRunning(live, running)) {
          return false;
        }
        const { sessionId } = session;
        const { execId } = running.output.exec;
        if (actorsOf(session.state).length > 0) {
          for (const piece of pieces(bytes)) {
            running.pieces += 1;
            yield* ledger.within.show(session, (state) => ({
              state,
              events: [
                {
                  type: "exec/ptyDelta",
                  sessionId,
                  execId,
                  seq: running.pieces,
                  channel: "pty",
                  dataBase64: piece.toBase64(),
                },
              ],
            }));
          }
        }
        const { done, envelopes } = running.prepared.hear(
          running.decoder.decode(bytes, { stream: true }),
        );
        running.output = yield* taken(
          session,
          runtimeId,
          running.output,
          envelopes,
        );
        const { exec } = running.output;
        yield* ledger.within.show(session, (state) => said(state, exec));
        return done;
      }),
    );

  /** The exec's end, its checkpoint committed with it. */
  const end = Effect.fnUntraced(function* (
    session: Session,
    { runtimeId }: SessionRuntime,
    { output, interrupting }: Running,
  ) {
    const { sessionId, state } = session;
    const { exec } = output;
    const { commit } = ledger.within;
    if (interrupting) {
      return yield* commit(session, (before, atMs) =>
        andThen(
          finished(before, exec, { how: "controller_request" }, atMs),
          idle,
        ),
      );
    }
    const how = output.failed ? "error" : "ok";
    if (state.durabilityMode === "ephemeral") {
      return yield* commit(session, (before, atMs) =>
        andThen(finished(before, exec, { how }, atMs), idle),
      );
    }
    const failing = (reason: string) =>
      Effect.asVoid(
        ledger.within.settle(session, (before, atMs, unkept) =>
          andThen(
            finished(before, exec, { how: "error", error: reason }, atMs),
            (after) =>
              notCommitted(after, exec.execId, because(reason, unkept), atMs),
          ),
        ),
      );
    const outcome = committing(
      output,
      runtimeId,
      checkpointReuse && Option.isSome(state.checkpoint),
    );
    if (Result.isFailure(outcome)) {
      return yield* failing(outcome.failure);
    }
    // Before the checkpoint is written: a server whose generation is stale, as one restored from a
    // save the state directory moved on from, writes nothing over what is newer.
    yield* generation.move;
    const written = yield* Effect.result(
      Option.match(outcome.success, {
        onNone: () => Effect.succeed(Option.none<Checkpoint>()),
        onSome: (each) =>
          Effect.map(checkpoints.commit(sessionId, each), ({ manifest }) =>
            Option.some(manifest),
          ),
      }),
    );
    if (Result.isFailure(written)) {
      return yield* failing(written.failure.message);
    }
    const checkpoint = written.success;
    // Once its manifest is written, a checkpoint is committed, whatever comes of the rest: nobody is
    // told that it was not.
    return yield* commit(session, (before, atMs) =>
      Option.match(checkpoint, {
        onNone: () => andThen(finished(before, exec, { how }, atMs), idle),
        onSome: (each) =>
          andThen(
            andThen(committed(before, each), (after) =>
              finished(after, exec, { how }, atMs),
            ),
            idle,
          ),
      }),
    ).pipe(
      Effect.catch((error) =>
        Option.match(checkpoint, {
          onNone: () => Effect.fail(error),
          onSome: (each) => {
            const reason = `checkpoint ${each.revision} committed, but its session metadata could not be persisted: ${error.message}`;
            return Effect.asVoid(
              ledger.within.settle(session, (before, atMs, unkept) =>
                andThen(
                  andThen(committed(before, each), (after) =>
                    finished(
                      after,
                      exec,
                      { how: "error", error: reason },
                      atMs,
                    ),
                  ),
                  (after) => quarantined(after, because(reason, unkept), atMs),
                ),
              ),
            );
          },
        }),
      ),
    );
  });

  /**
   * Ends `running`, which its runtime has ended, unless something else has. None ends while the
   * server is saved, as none starts: the save caught it running, and a restore tells it how it came
   * back, which the restored server hears of only after it runs on.
   */
  const ending = (
    session: Session,
    runtime: SessionRuntime,
    live: Live,
    running: Running,
  ): Effect.Effect<void, Effect.Error<ReturnType<typeof end>>> =>
    ledger
      .exclusively(
        Effect.gen(function* () {
          if (!isRunning(live, running)) {
            return "done" satisfies Done;
          }
          if (yield* sandbox.isSaved) {
            return "saved" satisfies Done;
          }
          yield* end(session, runtime, running);
          yield* release(live, running);
          return "done" satisfies Done;
        }),
      )
      .pipe(
        Effect.flatMap((done) =>
          done === "saved"
            ? Effect.andThen(
                sandbox.running,
                ending(session, runtime, live, running),
              )
            : Effect.void,
        ),
      );

  /** Has `live` run `exec`, unless it is given no more, or `exec` has been interrupted. */
  const begin = (
    session: Session,
    live: Live,
    exec: Exec,
    running: Running,
  ): Effect.Effect<
    Given,
    Effect.Error<ReturnType<typeof ledger.within.commit>>
  > =>
    ledger
      .exclusively(
        Effect.gen(function* () {
          if (live.spent || session.state.status === "quarantined") {
            return Option.some<Given>("refused");
          }
          // None starts while the server is saved: the save said what ran.
          if (yield* sandbox.isSaved) {
            return Option.none<Given>();
          }
          const kept = session.state.history.find(
            ({ execId }) => execId === exec.execId,
          );
          if (kept !== undefined && !isPending(kept)) {
            return Option.some<Given>("interrupted");
          }
          yield* ledger.within.commit(session, (state, atMs) =>
            began(state, exec, atMs),
          );
          const now = session.state.history.find(
            ({ execId }) => execId === exec.execId,
          );
          running.output = outputOf(now ?? exec);
          live.running = Option.some(running);
          return Option.some<Given>("begun");
        }),
      )
      .pipe(
        Effect.flatMap(
          Option.match({
            onNone: () =>
              Effect.andThen(
                sandbox.running,
                begin(session, live, exec, running),
              ),
            onSome: Effect.succeed,
          }),
        ),
      );

  /** Runs `exec` to its end: whether `live` goes on to another. */
  const perform = (
    session: Session,
    runtime: SessionRuntime,
    live: Live,
    exec: Exec,
  ) =>
    Effect.scoped(
      Effect.gen(function* () {
        const prepared = yield* sandbox.holdingFiles(
          Effect.flatMap(
            session.state.durabilityMode === "checkpointed"
              ? checkpointOf(session, runtime)
              : Effect.succeedNone,
            (checkpoint) => prepare(session, runtime, exec, checkpoint),
          ),
        );
        const running = yield* runningOf(prepared, exec);
        const given = yield* begin(session, live, exec, running);
        if (given !== "begun") {
          return given === "interrupted";
        }
        yield* live.runtime.write(prepared.input).pipe(
          // What one that is no more could not be written is said of its end.
          Effect.catchIf(
            () => true,
            (error) =>
              Effect.flatMap(live.runtime.isGone, (gone) =>
                gone ? Effect.void : Effect.fail(error),
              ),
          ),
          Effect.ensuring(running.given.open),
        );
        yield* Deferred.await(running.over);
        return true;
      }),
    );

  /** Has a runtime just restored run its probe, which it must answer. */
  const probe = (
    session: Session,
    runtime: SessionRuntime,
    live: LiveRuntime,
  ): Effect.Effect<void, SessionFailed> =>
    Effect.scoped(
      Effect.gen(function* () {
        const { sessionId, state } = session;
        const atMs = yield* Clock.currentTimeMillis;
        const exec = started(
          {
            execId: `internal_probe_${state.runtimeGeneration}`,
            code: runtime.probe.code,
            status: "queued",
            submittedAtMs: atMs,
            messages: [],
          },
          atMs,
        );
        const prepared = yield* prepare(
          session,
          runtime,
          exec,
          // One that cannot be read is found as the session comes back, and not by what it runs next.
          yield* checkpoints.read(sessionId),
        );
        const decoder = new TextDecoder();
        let output = outputOf(exec);
        yield* live.write(prepared.input);
        yield* live.output.pipe(
          Stream.runForEachWhile((bytes) =>
            Effect.map(Clock.currentTimeMillis, (heardAtMs) => {
              const { done, envelopes } = prepared.hear(
                decoder.decode(bytes, { stream: true }),
              );
              output = Arr.reduce(envelopes, output, (before, envelope) =>
                envelope.kind === "image"
                  ? before
                  : heard(before, envelope, runtime.runtimeId, heardAtMs),
              );
              return !done;
            }),
          ),
          Effect.raceFirst(
            Effect.andThen(
              sandbox.sleep(PROBE_TIMEOUT),
              new SessionFailed({
                sessionId,
                reason: `runtime did not answer within ${Duration.toMillis(PROBE_TIMEOUT)} ms`,
              }),
            ),
          ),
        );
        const endedAtMs = yield* Clock.currentTimeMillis;
        const answered = ended(
          output.exec,
          output.failed ? "error" : "ok",
          endedAtMs,
        );
        yield* Effect.annotateCurrentSpan("bayma.exec.status", answered.status);
        const wrong = runtime.probe.wrong(answered);
        yield* Option.match(wrong, {
          onNone: () => Effect.void,
          onSome: (reason) =>
            Effect.fail(new SessionFailed({ sessionId, reason })),
        });
      }),
    ).pipe(
      Effect.withSpan("bayma.exec", {
        attributes: {
          ...attributesOf(session),
          "bayma.exec.id": `internal_probe_${session.state.runtimeGeneration}`,
          "bayma.exec.internal": true,
        },
      }),
      Effect.mapError(
        ({ message }) =>
          new SessionFailed({ sessionId: session.sessionId, reason: message }),
      ),
    );

  return { checkpointOf, hear, ending, perform, probe };
});

export type Execs = Effect.Success<ReturnType<typeof makeExecs>>;
