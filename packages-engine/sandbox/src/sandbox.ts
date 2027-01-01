/** Whether the server is saved, and what waits on it. */
import { Context, type Duration, Effect, Latch, Layer } from "effect";

/** A turn of the event loop, in which the server reads what has come. */
const polled: Effect.Effect<void> = Effect.callback<void>((resume) => {
  const turn = setImmediate(() => {
    resume(Effect.void);
  });
  return Effect.sync(() => {
    clearImmediate(turn);
  });
});

export class Sandbox extends Context.Service<
  Sandbox,
  {
    /** Whether the server is saved, between a save and its restore or resume. */
    readonly isSaved: Effect.Effect<boolean>;
    /** The server is about to be saved, with the sandbox it runs in. */
    readonly save: Effect.Effect<void>;
    /** The server runs on: restored, or never saved after all. */
    readonly resume: Effect.Effect<void>;
    /** Waits for the server to run on: not at all while it is not saved. */
    readonly running: Effect.Effect<void>;
    /** Waits for the server to be saved. */
    readonly saving: Effect.Effect<void>;
    /**
     * Waits for `duration` of the time the server runs. A restore moves the clocks on by however long
     * the sandbox stayed saved, and the restored server runs on before it hears of the restore, so a
     * wait begun before the save would end at once, measuring time the server never ran. One that
     * would end while the server is saved begins again, whole, once it resumes.
     *
     * And it ends only once the server has read what came by then, which may be what it was waited
     * for. A timer's time is the clock's, which runs on while the server does not, as a restored
     * server waits for its pages, and the timers that came due meanwhile are run before what came is
     * read: so it waits for the poll that follows, which reads it. A connection that came meanwhile is
     * only read in the poll after that, so a request on one is not.
     */
    readonly sleep: (duration: Duration.Input) => Effect.Effect<void>;
    /**
     * Runs `work`, which holds files open while it runs, once the server is not saved. A save waits
     * for any that runs to end (filesClosed), and none starts while the server is saved: a host
     * restores a sandbox only where each file it held open is as it was, and one saved live runs on,
     * its files with it, so a save that caught a file open could not be restored once that file moved
     * on. Work that would run on long, as a process does, is to end as the server is saved (saving).
     */
    readonly holdingFiles: <A, E, R>(
      work: Effect.Effect<A, E, R>,
    ) => Effect.Effect<A, E, R>;
    /** Waits for no work that holds files open to run. */
    readonly filesClosed: Effect.Effect<void>;
    /**
     * Whether the server, saved, resumes within `seconds` of the time it runs: at once where it is
     * not saved. They are counted one at a time, which a restore's jump of the clocks moves on by one
     * at most.
     */
    readonly resumesWithin: (seconds: number) => Effect.Effect<boolean>;
  }
>()("@bayma/sandbox/Sandbox") {}

const make = Effect.gen(function* () {
  const running = yield* Latch.make(true);
  const saving = yield* Latch.make(false);
  const closed = yield* Latch.make(true);
  let holding = 0;

  const sleep = (duration: Duration.Input): Effect.Effect<void> =>
    Effect.sleep(duration).pipe(
      Effect.andThen(running.isOpen() ? polled : Effect.void),
      Effect.andThen(
        Effect.suspend(() =>
          running.isOpen()
            ? Effect.void
            : Effect.andThen(running.await, sleep(duration)),
        ),
      ),
    );

  const holdingFiles = <A, E, R>(
    work: Effect.Effect<A, E, R>,
  ): Effect.Effect<A, E, R> =>
    Effect.andThen(
      running.await,
      // Another may have saved the server since this was let on.
      Effect.suspend(() =>
        running.isOpen()
          ? Effect.acquireUseRelease(
              Effect.sync(() => {
                holding += 1;
                closed.closeUnsafe();
              }),
              () => work,
              () =>
                Effect.sync(() => {
                  holding -= 1;
                  if (holding === 0) {
                    closed.openUnsafe();
                  }
                }),
            )
          : holdingFiles(work),
      ),
    );

  return Sandbox.of({
    isSaved: Effect.sync(() => !running.isOpen()),
    save: Effect.andThen(running.close, Effect.asVoid(saving.open)),
    resume: Effect.andThen(saving.close, Effect.asVoid(running.open)),
    running: running.await,
    saving: saving.await,
    sleep,
    holdingFiles,
    filesClosed: closed.await,
    resumesWithin: (seconds) =>
      Effect.raceFirst(
        Effect.as(running.await, true),
        Effect.as(
          Effect.repeat(Effect.sleep("1 second"), { times: seconds - 1 }),
          false,
        ),
      ),
  });
});

export const layer: Layer.Layer<Sandbox> = Layer.effect(Sandbox, make);
