/**
 * A Docker Engine for tests, on a socket of its own: as much of the API as bayma calls, answered
 * over raw connections as Docker answers them, attach's stream and its half-close among it. Its
 * containers say they started on stderr, echo their stdin to stdout, and exit when it ends, when
 * they are killed, or, where they read none, at once.
 */
import {
  ContainerCreateRequestJson,
  type ImageInspect,
  type ImageSummary,
} from "@bayma/docker-generated";
import { make as listen } from "@effect/platform-node/NodeSocketServer";
import {
  Bytes,
  Deferred,
  Effect,
  Exit,
  FileSystem,
  Option,
  Path,
  Schema,
  Scope,
} from "effect";
import { type Socket } from "effect/socket";

/** A request the engine was sent. */
export interface Asked {
  readonly method: string;
  readonly path: string;
  readonly query: Readonly<Record<string, string>>;
}

/** A container made of the engine, as it is now. */
export interface FakeContainer {
  readonly id: string;
  readonly spec: ContainerCreateRequestJson;
  readonly started: boolean;
  readonly removed: boolean;
  readonly signals: ReadonlyArray<string>;
  readonly stdin: string;
}

export interface FakeDockerOptions {
  /** The images it has, by every reference that names them. */
  readonly images?: Readonly<Record<string, ImageInspect & ImageSummary>>;
  /** The images it has a container of already, which runs. */
  readonly running?: ReadonlyArray<string>;
  /** The lines a pull is answered with. */
  readonly pull?: ReadonlyArray<string>;
  /** The status a container exits with of itself, by its command. */
  readonly exitStatus?: (command: string) => number;
}

/** The engine: where it listens, and what has come of it. */
export interface FakeDocker {
  readonly socketPath: string;
  readonly asked: ReadonlyArray<Asked>;
  readonly containers: Effect.Effect<ReadonlyArray<FakeContainer>>;
  readonly removedImages: ReadonlyArray<string>;
  /** Waits for a container to have started. */
  readonly started: Effect.Effect<void>;
}

const SIGNALS: Readonly<Record<string, number>> = {
  SIGHUP: 1,
  SIGINT: 2,
  SIGTERM: 15,
};
const HEAD_END = "\r\n\r\n";

interface Running {
  readonly id: string;
  readonly spec: ContainerCreateRequestJson;
  readonly signals: Array<string>;
  readonly exited: Deferred.Deferred<number>;
  /** What writes to who is attached to it. */
  write: (stream: 1 | 2, text: string) => Effect.Effect<void>;
  stdin: string;
  started: boolean;
  removed: boolean;
}

const encode = (text: string): Uint8Array => new TextEncoder().encode(text);
const decode = (bytes: Uint8Array): string => new TextDecoder().decode(bytes);

/** `text` as Docker frames what a container writes to `stream`. */
export const frame = (stream: 1 | 2, text: string): Uint8Array => {
  const data = encode(text);
  const header = new DataView(new ArrayBuffer(8));
  header.setUint8(0, stream);
  header.setUint32(4, data.length);
  return Bytes.concat([new Uint8Array(header.buffer), data]);
};

const Spec = Schema.fromJsonString(ContainerCreateRequestJson);

/** Starts an engine, which ends with the scope. */
export const fakeDocker = Effect.fn("fakeDocker")(function* ({
  images = {},
  running = [],
  pull = [],
  exitStatus = () => 0,
}: FakeDockerOptions = {}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: "docker-" });
  const socketPath = path.join(directory, "docker.sock");
  const asked: Array<Asked> = [];
  const containers = new Map<string, Running>();
  const removedImages: Array<string> = [];
  const started = yield* Deferred.make<void>();

  const exit = (container: Running, status: number): Effect.Effect<void> =>
    Effect.suspend(() => {
      // A container that is removed as it exits is gone once it has.
      container.removed = true;
      return Effect.asVoid(Deferred.succeed(container.exited, status));
    });

  const make = Effect.fnUntraced(function* (spec: ContainerCreateRequestJson) {
    const id = `container${containers.size + 1}`;
    containers.set(id, {
      id,
      spec,
      signals: [],
      exited: yield* Deferred.make<number>(),
      write: () => Effect.void,
      stdin: "",
      started: false,
      removed: false,
    });
    return id;
  });

  interface Connection {
    readonly say: (data: string | Uint8Array) => Effect.Effect<void>;
    /** What comes next, or nothing once the other side has ended. */
    readonly hear: Effect.Effect<Option.Option<Uint8Array>>;
  }

  const answer = (
    { say }: Connection,
    status: number,
    body?: Schema.Json,
  ): Effect.Effect<void> => {
    const text = body === undefined ? "" : JSON.stringify(body);
    return say(
      `HTTP/1.1 ${status} Fake\r\nContent-Type: application/json\r\nContent-Length: ${encode(text).length}\r\nConnection: close${HEAD_END}${text}`,
    );
  };
  /** Answers with a body that ends as the connection does. */
  const begin = ({ say }: Connection): Effect.Effect<void> =>
    say(
      `HTTP/1.1 200 Fake\r\nContent-Type: application/json\r\nConnection: close${HEAD_END}`,
    );

  const attach = Effect.fnUntraced(function* (
    container: Running,
    connection: Connection,
  ) {
    container.write = (stream, text) => connection.say(frame(stream, text));
    yield* connection.say(
      `HTTP/1.1 101 UPGRADED\r\nContent-Type: application/vnd.docker.multiplexed-stream\r\nConnection: Upgrade\r\nUpgrade: tcp${HEAD_END}`,
    );
    const echo = Effect.gen(function* () {
      for (;;) {
        const heard = yield* connection.hear;
        if (Option.isNone(heard)) {
          break;
        }
        const text = decode(heard.value);
        container.stdin += text;
        yield* connection.say(frame(1, text));
      }
      yield* container.spec.OpenStdin && container.started
        ? exit(container, exitStatus(container.spec.Cmd[0] ?? ""))
        : Effect.void;
      return yield* Effect.never;
    });
    yield* Effect.raceFirst(echo, Deferred.await(container.exited));
  });

  const ofContainer = Effect.fnUntraced(function* (
    container: Running,
    action: string | undefined,
    query: Readonly<Record<string, string>>,
    connection: Connection,
  ) {
    switch (action) {
      case "attach":
        return yield* attach(container, connection);
      case "wait":
        yield* begin(connection);
        return yield* connection.say(
          JSON.stringify({
            StatusCode: yield* Deferred.await(container.exited),
            Error: null,
          }),
        );
      case "start":
        container.started = true;
        yield* answer(connection, 204);
        yield* container.write(2, "started\n");
        yield* Deferred.succeed(started, undefined);
        // Without a stdin, it has nothing to wait for.
        return yield* container.spec.OpenStdin
          ? Effect.void
          : exit(container, exitStatus(container.spec.Cmd[0] ?? ""));
      case "kill": {
        const signal = query["signal"] ?? "SIGKILL";
        container.signals.push(signal);
        yield* answer(connection, 204);
        return yield* exit(container, 128 + (SIGNALS[signal] ?? 9));
      }
      case undefined:
      default:
        return yield* answer(connection, 404, { message: "page not found" });
    }
  });

  const handle = Effect.fnUntraced(function* (
    { method, path: at, query }: Asked,
    body: string,
    connection: Connection,
  ) {
    const reply = (status: number, value?: Schema.Json) =>
      answer(connection, status, value);
    const [, kind, ...rest] = at.split("/");
    switch (`${method} /${kind ?? ""}`) {
      case "GET /version":
        return yield* reply(200, { Version: "29.0.0", ApiVersion: "1.52" });
      case "GET /images": {
        if (at === "/images/json") {
          return yield* reply(200, [...new Set(Object.values(images))]);
        }
        const image = images[rest.slice(0, -1).join("/")];
        return yield* image === undefined
          ? reply(404, { message: "No such image" })
          : reply(200, image);
      }
      case "DELETE /images":
        removedImages.push(rest.join("/"));
        return yield* reply(200, []);
      case "POST /images":
        yield* begin(connection);
        return yield* connection.say(
          pull.map((line) => `${line}\r\n`).join(""),
        );
      default:
    }
    if (at === "/containers/json") {
      return yield* reply(
        200,
        [
          ...running,
          ...[...containers.values()].flatMap((each) =>
            each.started && !each.removed ? [each.spec.Image] : [],
          ),
        ].map((Image) => ({ Image, State: "running" })),
      );
    }
    if (at === "/containers/create") {
      const spec = yield* Effect.orDie(Schema.decodeEffect(Spec)(body));
      return yield* images[spec.Image] === undefined
        ? reply(404, { message: `No such image: ${spec.Image}` })
        : Effect.flatMap(make(spec), (Id) => reply(201, { Id, Warnings: [] }));
    }
    const container = containers.get(rest[0] ?? "");
    if (container === undefined) {
      return yield* reply(404, { message: "No such container" });
    }
    if (method === "DELETE") {
      container.removed = true;
      return yield* reply(204);
    }
    return yield* ofContainer(container, rest[1], query, connection);
  });

  const serve = Effect.fnUntraced(function* (socket: Socket.Socket) {
    const reader = yield* socket.reader;
    const writing = yield* Scope.make();
    const writer = yield* Scope.provide(socket.writer, writing);
    const connection: Connection = {
      say: (data) => Effect.ignore(writer.write(data)),
      hear: Effect.map(Effect.option(reader.pull), (heard) =>
        Option.map(heard, (chunks) =>
          Bytes.concat(
            chunks.map((each) =>
              typeof each === "string" ? encode(each) : each,
            ),
          ),
        ),
      ),
    };
    let text = "";
    for (;;) {
      const heard = yield* connection.hear;
      if (Option.isNone(heard)) {
        return;
      }
      text += decode(heard.value);
      const end = text.indexOf(HEAD_END);
      const length = Number(
        /^content-length:\s*(?<length>\d+)\r$/imu.exec(text)?.groups?.[
          "length"
        ] ?? 0,
      );
      if (end !== -1 && text.length >= end + HEAD_END.length + length) {
        break;
      }
    }
    const [method = "", target = ""] = text.split(" ");
    const url = new URL(target, "http://docker");
    const request: Asked = {
      method,
      path: decodeURIComponent(url.pathname.replace(/^\/v1\.44/u, "")),
      query: Object.fromEntries(url.searchParams),
    };
    asked.push(request);
    yield* handle(
      request,
      text.slice(text.indexOf(HEAD_END) + HEAD_END.length),
      connection,
    );
    yield* Scope.close(writing, Exit.void);
    // Until the other side has read it all, and ended.
    yield* Effect.ignore(Effect.forever(reader.pull));
  }, Effect.scoped);

  const server = yield* listen({ path: socketPath, allowHalfOpen: true });
  yield* Effect.forkScoped(server.run(serve));
  return {
    socketPath,
    asked,
    removedImages,
    started: Deferred.await(started),
    containers: Effect.sync(() =>
      [...containers.values()].map((each) => ({
        id: each.id,
        spec: each.spec,
        started: each.started,
        removed: each.removed,
        signals: [...each.signals],
        stdin: each.stdin,
      })),
    ),
  } satisfies FakeDocker;
});
