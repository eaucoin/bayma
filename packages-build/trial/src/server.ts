/** A bayma serving MCP on its standard streams, asked as any client asks one. */
import {
  type Cause,
  Deferred,
  Effect,
  Exit,
  Option,
  Queue,
  Ref,
  Schema,
  type Scope,
  Stream,
} from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

type Json = Schema.Json;

/** The server could not be asked, or did not answer. */
export class ServerFailed extends Schema.TaggedError<ServerFailed>()(
  "ServerFailed",
  { doing: Schema.String, said: Schema.String },
) {
  override get message(): string {
    return `${this.doing}: ${this.said}`;
  }
}

const Message = Schema.fromJsonString(
  Schema.Struct({
    id: Schema.optionalKey(Schema.Number),
    method: Schema.optionalKey(Schema.String),
    result: Schema.optionalKey(Schema.Json),
    error: Schema.optionalKey(Schema.Json),
  }),
);

/** Sends `pid` the signal `name`, where it has not ended, and waits for nothing. */
export const signal = (
  pid: number,
  name: ChildProcess.Signal,
): Effect.Effect<void> =>
  Effect.ignore(
    Effect.try({
      // eslint-disable-next-line no-restricted-globals -- Effect's kill waits for the end of what it signals
      try: () => process.kill(pid, name),
      catch: () => "it has ended",
    }),
  );

/** A client's side of a connection to a server, over which it is asked one thing after another. */
export interface Asked {
  /** What the server answers `method` with: its result, or its error. */
  readonly ask: (
    method: string,
    params: Json,
  ) => Effect.Effect<Json, ServerFailed>;
  readonly tell: (method: string) => Effect.Effect<void>;
}

/** A server's process. */
export interface Running {
  /** What the server has said to its operator, on its stderr. */
  readonly said: Effect.Effect<string>;
  readonly pid: number;
  /** Sends the server `signal`. */
  readonly signal: (signal: ChildProcess.Signal) => Effect.Effect<void>;
  /** Waits for the server's end: what it exited with, or nothing where a signal ended it. */
  readonly ended: Effect.Effect<number | undefined>;
}

/** A server that one client has its standard streams of. */
export interface Server extends Asked, Running {
  /** The methods of what the server has said unasked, each once, sorted. */
  readonly heard: Effect.Effect<ReadonlyArray<string>>;
}

/** Starts `command`; its end, which closing the scope waits for, is asked by closing its input. */
export const serve = Effect.fn("serve")(function* (
  command: ChildProcess.StandardCommand,
): Effect.fn.Return<
  Server,
  ServerFailed,
  ChildProcessSpawner.ChildProcessSpawner | Scope.Scope
> {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const input = yield* Queue.make<Uint8Array, Cause.Done>();
  const child = yield* spawner
    .spawn(
      ChildProcess.make(command.command, command.args, {
        ...command.options,
        stdin: { stream: Stream.fromQueue(input), endOnDone: true },
      }),
    )
    .pipe(
      Effect.mapError(
        (error) => new ServerFailed({ doing: "starting", said: error.message }),
      ),
    );
  const waiting = yield* Ref.make(
    new Map<number, Deferred.Deferred<Json, ServerFailed>>(),
  );
  const unasked = yield* Ref.make(new Set<string>());
  const complaints = yield* Ref.make("");
  const last = yield* Ref.make(0);

  const received = Effect.fnUntraced(function* (line: string) {
    const message = yield* Schema.decodeEffect(Message)(line);
    const asked =
      message.id === undefined
        ? undefined
        : (yield* Ref.get(waiting)).get(message.id);
    if (asked !== undefined) {
      yield* Deferred.succeed(
        asked,
        message.error === undefined
          ? (message.result ?? null)
          : { error: message.error },
      );
    } else if (message.method !== undefined) {
      const { method } = message;
      yield* Ref.update(unasked, (known) => new Set([...known, method]));
    }
  });

  yield* Effect.forkScoped(
    Stream.runForEach(Stream.decodeText(child.stderr), (text) =>
      Ref.update(complaints, (said) => said + text),
    ),
  );
  // What is asked and not answered as the server ends, or says what is no message, fails.
  yield* Effect.forkScoped(
    Stream.runForEach(
      Stream.splitLines(Stream.decodeText(child.stdout)),
      (line) => (line === "" ? Effect.void : received(line)),
    ).pipe(
      Effect.exit,
      Effect.flatMap(
        Effect.fnUntraced(function* (end) {
          const said = Exit.isFailure(end)
            ? String(end.cause)
            : yield* Ref.get(complaints);
          yield* Effect.forEach((yield* Ref.get(waiting)).values(), (asked) =>
            Deferred.fail(
              asked,
              new ServerFailed({ doing: "waiting for an answer", said }),
            ),
          );
        }),
      ),
    ),
  );
  yield* Effect.addFinalizer(() =>
    Effect.andThen(Queue.end(input), Effect.ignore(child.exitCode)),
  );

  const send = (message: Json) =>
    Effect.asVoid(
      Queue.offer(
        input,
        new TextEncoder().encode(`${JSON.stringify(message)}\n`),
      ),
    );
  return {
    ask: Effect.fn("ask")(function* (method, params) {
      const id = yield* Ref.updateAndGet(last, (now) => now + 1);
      const answer = yield* Deferred.make<Json, ServerFailed>();
      yield* Ref.update(waiting, (all) => new Map(all).set(id, answer));
      yield* send({ jsonrpc: "2.0", id, method, params });
      const answered = yield* Effect.timeoutOption(
        Deferred.await(answer),
        "6 minutes",
      );
      if (Option.isNone(answered)) {
        return yield* new ServerFailed({
          doing: `asking ${method}`,
          said: `no answer in six minutes; ${yield* Ref.get(complaints)}`,
        });
      }
      return answered.value;
    }),
    tell: (method) => send({ jsonrpc: "2.0", method }),
    heard: Effect.map(Ref.get(unasked), (known) => [...known].toSorted()),
    said: Ref.get(complaints),
    pid: child.pid,
    signal: (name) => signal(child.pid, name),
    ended: Effect.orElseSucceed(child.exitCode, () => undefined),
  };
});
