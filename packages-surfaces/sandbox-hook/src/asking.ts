/** The hook's side: what asks the server. */
import { failureMessage } from "@bayma/core/failure";
import { makeNet } from "@effect/platform-node/NodeSocket";
import {
  Effect,
  FileSystem,
  Option,
  Path,
  type PlatformError,
  Predicate,
} from "effect";
import { type Socket } from "effect/socket";

import {
  formatRequest,
  HookRefused,
  type HookRequest,
  hookSocket,
  parseDone,
} from "./protocol.ts";

// What the system said of a failure, in its own words, which the image's own hook says too.
const causeOf = (error: PlatformError.PlatformError | Socket.SocketError) =>
  failureMessage(
    Predicate.hasProperty(error.reason, "cause") &&
      error.reason.cause !== undefined
      ? error.reason.cause
      : error,
  );

const isEnd = ({ reason }: Socket.SocketError): boolean =>
  Predicate.isTagged(reason, "SocketCloseError");

/** What is answered to `line` on the socket at `path`, all of it. */
const answerTo = (
  path: string,
  line: string,
): Effect.Effect<string, Socket.SocketError> =>
  Effect.gen(function* () {
    const socket = yield* makeNet({ path });
    const reader = yield* socket.reader;
    const writer = yield* socket.writer;
    yield* writer.write(line);
    const decoder = new TextDecoder();
    let answer = "";
    yield* reader.pull.pipe(
      Effect.map((chunks) => {
        for (const chunk of chunks) {
          answer +=
            typeof chunk === "string"
              ? chunk
              : decoder.decode(chunk, { stream: true });
        }
      }),
      Effect.forever,
      Effect.catchIf(isEnd, () => Effect.void),
    );
    return answer;
  }).pipe(Effect.scoped);

/**
 * Has the server of `stateDir` do what `request` says, and waits for it to have: what it answers, a
 * save what it caught, as JSON (SandboxSave), the others nothing.
 */
export const askServer = (
  stateDir: string,
  request: HookRequest,
): Effect.Effect<
  Option.Option<string>,
  HookRefused,
  FileSystem.FileSystem | Path.Path
> =>
  Effect.gen(function* () {
    const files = yield* FileSystem.FileSystem;
    const paths = yield* Path.Path;
    // The server's state directory is where its lease resolved it to.
    const resolved = yield* Effect.mapError(
      files.realPath(paths.resolve(stateDir)),
      (error) => new HookRefused({ reason: causeOf(error) }),
    );
    const path = yield* hookSocket(resolved);
    const answer = yield* Effect.mapError(
      answerTo(path, `${formatRequest(request)}\n`),
      (error) =>
        new HookRefused({
          reason: `no bayma server answers on ${path}: ${causeOf(error)}`,
        }),
    );
    return yield* Option.match(parseDone(answer), {
      onNone: () =>
        Effect.fail(
          new HookRefused({
            reason: `the bayma server of ${stateDir} could not ${request.mode}: ${answer.trimEnd() || "it closed the connection"}`,
          }),
        ),
      onSome: Effect.succeed,
    });
  });
