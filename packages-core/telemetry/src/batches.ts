/** Records gathered as they come, and sent some at a time. */
import { Effect, Latch, Queue, type Scope, Semaphore } from "effect";

import { type Batching } from "./settings.ts";

export interface Batches<A> {
  /** Holds `item` to be sent, or drops it where as many are held as may be. */
  readonly add: (item: A) => void;
  /** Sends what is held, and waits for what is being sent. */
  readonly flush: Effect.Effect<void>;
}

/** What is added, sent once the first of it has waited `interval`, or `size` of it have come. */
export const makeBatches = <A>(
  { interval, size, held }: Batching,
  send: (items: ReadonlyArray<A>) => Effect.Effect<unknown>,
): Effect.Effect<Batches<A>, never, Scope.Scope> =>
  Effect.gen(function* () {
    const queue = yield* Queue.dropping<A>(held);
    const full = yield* Latch.make();
    const sending = yield* Semaphore.make(1);

    /** Sends the `left` first of what is held. */
    const sendFirst = (left: number): Effect.Effect<void> =>
      left <= 0
        ? Effect.void
        : Queue.takeBetween(queue, 1, Math.min(left, size)).pipe(
            Effect.tap(send),
            Effect.flatMap((items) => sendFirst(left - items.length)),
          );
    const flush = Semaphore.withPermit(
      sending,
      Effect.suspend(() => sendFirst(Queue.sizeUnsafe(queue))),
    );

    yield* Queue.peek(queue).pipe(
      Effect.andThen(Effect.raceFirst(Effect.sleep(interval), full.await)),
      Effect.andThen(full.close),
      Effect.andThen(flush),
      Effect.forever,
      Effect.forkScoped,
    );
    return {
      add: (item) => {
        Queue.offerUnsafe(queue, item);
        if (Queue.sizeUnsafe(queue) >= size) {
          full.openUnsafe();
        }
      },
      flush,
    };
  });
