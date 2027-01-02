import { describeFailure, failureMessage } from "@bayma/core/failure";
import type { Committed } from "@bayma/persistence";
import {
  type LiveRuntime,
  type Prepared,
  RuntimeFailed,
  RuntimeLost,
  type SessionRuntime,
} from "@bayma/sessions";
import {
  Cause,
  Duration,
  Effect,
  Option,
  Queue,
  type Scope,
  Stream,
} from "effect";
import type { RuntimeBinding } from "../runtime/registry.ts";
import { RuntimeMemoryKilled } from "../runtime/memory-kills.ts";
import {
  payloadRuntimeDigest,
  preparePayloadRuntime,
} from "../runtime/payload-environment.ts";
import {
  ofThisRuntime,
  recordRuntimeDigest,
} from "../runtime/runtime-digest.ts";
import type {
  StartSessionInput,
  TransportSessionHandle,
} from "../runtime/transport.ts";
import type {
  RuntimeCheckpointSnapshot,
  SessionCheckpoint,
} from "../runtime/checkpoints.ts";
import type { ExecRecord } from "./exec-types.ts";

/** Said whole: what a failure gathers is lost with it once it is a reason. */
const failed = (error: unknown): RuntimeFailed =>
  new RuntimeFailed({
    reason:
      error instanceof AggregateError
        ? describeFailure(error)
        : failureMessage(error),
  });

const asked = <A>(use: () => Promise<A>): Effect.Effect<A, RuntimeFailed> =>
  Effect.tryPromise({ try: use, catch: failed });

const askedNow = <A>(use: () => A): Effect.Effect<A, RuntimeFailed> =>
  Effect.try({ try: use, catch: failed });

/** What is committed, as the runtimes' adapters are given it. */
const asSnapshot = ({
  manifest,
  payload,
}: Committed): RuntimeCheckpointSnapshot => ({
  manifest: manifest as SessionCheckpoint,
  payloadAbsolutePath: Option.getOrUndefined(payload),
});

/** The runtime of `binding`, as @bayma/sessions has one. */
export function runtimeOf(
  { adapter, transport }: RuntimeBinding,
  bundles: string,
): SessionRuntime {
  const { runtimeId } = adapter;
  const { snapshots, collectGarbage } = transport;

  /** What `open` opens, listened to from then on. */
  const live = (
    open: () => Promise<TransportSessionHandle>,
    prompts: boolean,
  ): Effect.Effect<LiveRuntime, RuntimeFailed, Scope.Scope> =>
    Effect.gen(function* () {
      const handle = yield* asked(open);
      let unsubscribe = () => {};
      const terminate = asked(async () => {
        unsubscribe();
        await transport.terminate(handle);
      });
      const printed = yield* Queue.unbounded<Uint8Array, RuntimeLost>();
      let gone = false;
      unsubscribe = yield* asked(async () => {
        if (prompts) await transport.waitForInitialPrompt(handle);
        return transport.subscribe(
          handle,
          (bytes) => void Queue.offerUnsafe(printed, bytes),
          (error) => {
            gone = true;
            Queue.failCauseUnsafe(
              printed,
              Cause.fail(
                new RuntimeLost({
                  reason: failureMessage(error),
                  kill:
                    error instanceof RuntimeMemoryKilled
                      ? Option.some({ limit: error.kill.limit })
                      : Option.none(),
                }),
              ),
            );
          },
        );
      }).pipe(
        Effect.tapError((error) =>
          Effect.mapError(
            terminate,
            (unended) =>
              new RuntimeFailed({
                reason: `runtime ${handle.sessionId} failed to start and cleanup was incomplete: ${error.message}; ${unended.message}`,
              }),
          ),
        ),
      );
      return {
        pid: handle.pid,
        output: Stream.fromQueue(printed),
        write: (text) => asked(() => transport.write(handle, text)),
        isGone: Effect.sync(() => gone),
        interrupt: asked(() => transport.interrupt(handle)),
        terminate,
        snapshot: (directory) =>
          snapshots
            ? asked(async () => {
                unsubscribe();
                const snapshot = await snapshots.snapshot(handle, directory);
                recordRuntimeDigest(directory, payloadRuntimeDigest(runtimeId));
                return snapshot;
              })
            : Effect.fail(failed("this server cannot take process snapshots")),
        collectGarbage: Option.map(
          Option.fromNullishOr(collectGarbage),
          (collect) => (within) =>
            asked(() =>
              collect.call(
                transport,
                handle,
                Duration.toMillis(Duration.fromInputUnsafe(within)),
              ),
            ),
        ),
      };
    });

  const inputOf = (
    starting: Pick<StartSessionInput, "cwd" | "scratchDir" | "sessionId">,
  ): StartSessionInput => ({
    ...starting,
    title: starting.sessionId,
    cols: 80,
    rows: 24,
  });

  return {
    runtimeId,
    keepsOfEachCell: Option.fromNullishOr(adapter.keepsOfEachCell),
    checkpointCodecs: adapter.checkpointCodecs,
    start: (starting) =>
      live(async () => {
        preparePayloadRuntime(runtimeId);
        return transport.startSession(inputOf(starting));
      }, true),
    restore: (starting, snapshot, directory) =>
      snapshots
        ? live(
            () => snapshots.restore(inputOf(starting), snapshot, directory),
            false,
          )
        : Effect.fail(failed("this server cannot restore process snapshots")),
    unsnapshottable: snapshots
      ? Effect.map(
          Effect.promise(() => snapshots.unavailableReason()),
          (reason) =>
            reason === undefined
              ? Option.none()
              : Option.some({ told: Option.some(reason) }),
        )
      : Effect.succeedSome({ told: Option.none() }),
    unrestorable: (snapshot, directory) =>
      Effect.sync(() =>
        snapshots
          ? Option.fromNullishOr(
              snapshots.unrestorable(
                snapshot,
                ofThisRuntime(
                  snapshot,
                  directory,
                  runtimeId,
                  payloadRuntimeDigest(runtimeId),
                ),
              ),
            )
          : Option.some({
              reason: "this server cannot restore process snapshots",
              elsewhere: false,
            }),
      ),
    prepare: (running) =>
      Effect.acquireRelease(
        askedNow(() =>
          adapter.prepareExec({
            rootDir: bundles,
            sessionId: running.sessionId,
            execId: running.execId,
            code: running.code,
            durabilityMode: running.durabilityMode,
            checkpoint: Option.getOrNull(
              Option.map(running.checkpoint, asSnapshot),
            ),
            checkpointReuse: running.checkpointReuse,
          }),
        ),
        ({ dispose }) => Effect.sync(() => dispose?.()),
      ).pipe(
        Effect.map(({ submitText, collector }): Prepared => ({
          input: submitText,
          hear: (text) => collector.push(text) as ReturnType<Prepared["hear"]>,
        })),
      ),
    probe: {
      code: adapter.doctor.probeCode,
      wrong: (exec) => {
        try {
          adapter.doctor.assertSuccess(exec as ExecRecord);
          return Option.none();
        } catch (error) {
          return Option.some(failureMessage(error));
        }
      },
    },
    leftBehind: (scratchDir, pid) =>
      transport.endedHostFiles?.(scratchDir, {
        pid,
      } as TransportSessionHandle) ?? [],
  };
}
