/** The Docker that listens on a socket, and what is asked of it. */
import { failureMessage } from "@bayma/core/failure";
import {
  type ContainerCreateRequestJson,
  type ContainerSummary,
  ContainerWait200,
  ErrorResponse,
  type ImageInspect,
  type ImageSummary,
  make as makeApi,
  type SystemVersion,
} from "@bayma/docker-generated";
import { layerNodeHttpOptions } from "@effect/platform-node/NodeHttpClient";
import {
  Cause,
  Context,
  Effect,
  Exit,
  FileSystem,
  Layer,
  Option,
  Predicate,
  Result,
  Schema,
  Scope,
  Stream,
} from "effect";
import {
  HttpClient,
  type HttpClientError,
  HttpClientRequest,
  type HttpClientResponse,
} from "effect/http";

import {
  codeOf,
  ContainerLost,
  type DockerError,
  DockerFailed,
  DockerRefused,
  DockerUnreachable,
  NoUnixSocket,
  PullFailed,
} from "./errors.ts";
import { type Frame, framesOf } from "./frames.ts";

/** The socket Docker listens on where nothing says another. */
export const DEFAULT_SOCKET = "/var/run/docker.sock";

// Paths are those of API version 1.44 (Docker 25), the oldest Docker 29 still serves.
const BASE = "http://docker/v1.44";

/** The socket DOCKER_HOST names, as `host`; Docker's own where it names none. */
export const socketOf = (
  host: string | undefined,
): Result.Result<string, NoUnixSocket> => {
  if (host === undefined || host === "") {
    return Result.succeed(DEFAULT_SOCKET);
  }
  return host.startsWith("unix://")
    ? Result.succeed(host.slice("unix://".length))
    : Result.fail(new NoUnixSocket({ host, fallback: DEFAULT_SOCKET }));
};

/** A line of a pull's progress, as Docker reports it. */
export const PullEvent = Schema.Struct({
  status: Schema.optionalKey(Schema.String),
  /** The layer it concerns, where it concerns one. */
  id: Schema.optionalKey(Schema.String),
  progressDetail: Schema.optionalKey(
    Schema.Struct({
      current: Schema.optionalKey(Schema.Number),
      total: Schema.optionalKey(Schema.Number),
    }),
  ),
  error: Schema.optionalKey(Schema.String),
});
export type PullEvent = typeof PullEvent.Type;

/** A container's streams, held. */
export interface Attached {
  /** What the container writes, which ends with it. */
  readonly output: Stream.Stream<Frame>;
  /** Writes to its stdin, unless it reads no more. */
  readonly write: (data: Uint8Array) => Effect.Effect<void>;
  /** Ends its stdin. What it writes still comes. */
  readonly end: Effect.Effect<void>;
}

/** A Docker Engine. */
export class Docker extends Context.Service<
  Docker,
  {
    readonly socketPath: string;
    readonly version: Effect.Effect<SystemVersion, DockerError>;
    /** The image, where Docker has one of `reference`. */
    readonly inspectImage: (
      reference: string,
    ) => Effect.Effect<Option.Option<ImageInspect>, DockerError>;
    readonly images: Effect.Effect<ReadonlyArray<ImageSummary>, DockerError>;
    /**
     * Pulls `repository` at `tag`, a tag or a digest, from a registry that asks for no login: its
     * progress, which ends once it is pulled.
     */
    readonly pull: (
      repository: string,
      tag: string,
    ) => Stream.Stream<PullEvent, DockerError | PullFailed>;
    /** Removes `reference`, and the image with its last. One already gone is no failure. */
    readonly removeImage: (
      reference: string,
    ) => Effect.Effect<void, DockerError>;
    /** The containers, running or not, of the image `ancestor`. */
    readonly containersOf: (
      ancestor: string,
    ) => Effect.Effect<ReadonlyArray<ContainerSummary>, DockerError>;
    /** Makes a container: its id. */
    readonly create: (
      spec: ContainerCreateRequestJson,
    ) => Effect.Effect<string, DockerError>;
    /** Attaches to a container's streams, its stdin too where `stdin`. */
    readonly attach: (
      id: string,
      stdin: boolean,
    ) => Effect.Effect<Attached, DockerError, Scope.Scope>;
    /**
     * Watches for a container to exit and be removed, as an auto-removed one is: the status it
     * exits with. Docker is watching once this returns, so that a container started then is not
     * gone unseen.
     */
    readonly watchExit: (
      id: string,
    ) => Effect.Effect<
      Effect.Effect<number, DockerError | ContainerLost>,
      DockerError,
      Scope.Scope
    >;
    readonly start: (id: string) => Effect.Effect<void, DockerError>;
    /** Sends `signal`. A container that no longer runs is no failure. */
    readonly kill: (
      id: string,
      signal: string,
    ) => Effect.Effect<void, DockerError>;
    /** Removes a container, running or not. One already gone is no failure. */
    readonly remove: (id: string) => Effect.Effect<void, DockerError>;
  }
>()("@bayma/docker/Docker") {}

const describe = (request: HttpClientRequest.HttpClientRequest): string =>
  `${request.method} ${decodeURIComponent(request.url.slice(BASE.length))}`;

const Refusal = Schema.fromJsonString(ErrorResponse);

/** What `response`, a refusal, says of why: its message, or all of it where it has none. */
const reasonOf = (
  response: HttpClientResponse.HttpClientResponse,
): Effect.Effect<string, HttpClientError.HttpClientError> =>
  Effect.map(response.text, (text) =>
    Option.match(Schema.decodeOption(Refusal)(text), {
      onSome: ({ message }) => message,
      onNone: () => text.trim() || "no message",
    }),
  );

/** The code of what an error is caused by, as the system gives one. */
const systemCode = (cause: unknown): string | undefined =>
  Predicate.hasProperty(cause, "code") && typeof cause.code === "string"
    ? cause.code
    : undefined;

const isDockerError = Schema.is(
  Schema.Union([DockerFailed, DockerRefused, DockerUnreachable]),
);
const absent = (error: DockerError): boolean =>
  Predicate.isTagged(error, "DockerRefused") && error.status === 404;
const notRunning = (error: DockerError): boolean =>
  Predicate.isTagged(error, "DockerRefused") &&
  [404, 409].includes(error.status);

const make = Effect.fnUntraced(function* (socketPath: string) {
  const fs = yield* FileSystem.FileSystem;
  // What apt-get there is to say, asked once Docker is not there.
  const debian = Effect.orElseSucceed(
    fs.exists("/etc/debian_version"),
    () => false,
  );

  const failed = Effect.fnUntraced(function* (
    error: HttpClientError.HttpClientError,
  ) {
    const call = describe(error.request);
    const code = codeOf(systemCode(error.cause) ?? "");
    return yield* code === undefined
      ? new DockerFailed({
          call,
          reason: failureMessage(error.cause ?? error),
        })
      : new DockerUnreachable({ socketPath, code, debian: yield* debian });
  });

  /** Docker, which answers below 400 or fails. */
  const client = (yield* HttpClient.HttpClient).pipe(
    HttpClient.mapRequest(HttpClientRequest.prependUrl(BASE)),
    HttpClient.transformResponse((answer) =>
      answer.pipe(
        Effect.flatMap((response) =>
          response.status < 400
            ? Effect.succeed(response)
            : Effect.flatMap(
                reasonOf(response),
                (reason) =>
                  new DockerRefused({
                    call: describe(response.request),
                    status: response.status,
                    reason,
                  }),
              ),
        ),
        Effect.catchTag("HttpClientError", failed),
        // Docker takes no part in a trace.
        Effect.provideService(HttpClient.TracerPropagationEnabled, false),
      ),
    ),
  );

  const api = makeApi(client);
  /** What `call` gives; an answer that is not as described is a failure of Docker's. */
  const answered = <A>(
    name: string,
    call: Effect.Effect<
      A,
      | DockerError
      | HttpClientError.HttpClientError
      | Schema.SchemaError
      | { readonly _tag: `${string}${400 | 404 | 409 | 500}` }
    >,
  ): Effect.Effect<A, DockerError> =>
    Effect.catch(call, (error) => {
      if (isDockerError(error)) {
        return Effect.fail(error);
      }
      return Predicate.isTagged(error, "HttpClientError")
        ? failed(error)
        : new DockerFailed({ call: name, reason: failureMessage(error) });
    });

  return Docker.of({
    socketPath,
    version: answered("GET /version", api.SystemVersion(undefined)),
    inspectImage: (reference) =>
      answered(
        `GET /images/${reference}/json`,
        api.ImageInspect(reference, undefined),
      ).pipe(
        Effect.map(Option.some),
        Effect.catchIf(absent, () => Effect.succeedNone),
      ),
    images: answered("GET /images/json", api.ImageList(undefined)),
    pull: (repository, tag) => {
      return Stream.unwrap(
        Effect.map(
          client.post("/images/create", {
            urlParams: { fromImage: repository, tag },
          }),
          // A pull that fails once it has begun still answers 200: its progress, one object a line,
          // ends with the error.
          (response) =>
            response.stream.pipe(
              Stream.catchTag("HttpClientError", (error) =>
                Stream.fromEffect(failed(error)),
              ),
              Stream.decodeText,
              Stream.splitLines,
              Stream.filter((line) => line.trim() !== ""),
              Stream.mapEffect((line) =>
                Schema.decodeEffect(Schema.fromJsonString(PullEvent))(line),
              ),
              Stream.catchTag("SchemaError", (error) =>
                Stream.fail(
                  new DockerFailed({
                    call: "POST /images/create",
                    reason: error.message,
                  }),
                ),
              ),
              Stream.mapEffect((event) =>
                event.error === undefined
                  ? Effect.succeed(event)
                  : new PullFailed({ repository, reason: event.error }),
              ),
            ),
        ),
      );
    },
    removeImage: (reference) =>
      answered(
        `DELETE /images/${reference}`,
        api.ImageDelete(reference, undefined),
      ).pipe(
        Effect.catchIf(absent, () => Effect.void),
        Effect.asVoid,
      ),
    containersOf: (ancestor) =>
      answered(
        "GET /containers/json",
        api.ContainerList({
          params: {
            all: true,
            filters: JSON.stringify({ ancestor: [ancestor] }),
          },
        }),
      ),
    create: (spec) =>
      Effect.map(
        answered(
          "POST /containers/create",
          api.ContainerCreate({ payload: spec }),
        ),
        ({ Id }) => Id,
      ),
    attach: Effect.fnUntraced(function* (id, stdin) {
      const response = yield* client.execute(
        HttpClientRequest.post(`/containers/${id}/attach`, {
          urlParams: {
            stream: "1",
            stdin: stdin ? "1" : "0",
            stdout: "1",
            stderr: "1",
          },
        }).pipe(HttpClientRequest.upgrade("tcp")),
      );
      const call = `POST /containers/${id}/attach`;
      const socket = yield* Effect.catch(response.upgrade, failed);
      const reader = yield* Effect.mapError(
        socket.reader,
        ({ message }) => new DockerFailed({ call, reason: message }),
      );
      // Its own, as letting go of the writer ends the container's stdin, and only that.
      const writing = yield* Scope.fork(yield* Effect.scope);
      const writer = yield* Scope.provide(socket.writer, writing);
      return {
        // The container's exit status is what came of it: a connection that breaks as it exits, as
        // one written to after its stdin closed does, ends its output no differently.
        output: Stream.fromPull(
          Effect.succeed(Effect.catch(reader.pull, () => Cause.done())),
        ).pipe(
          Stream.mapAccum(
            (): Uint8Array => new Uint8Array(),
            (pending, chunk) =>
              framesOf(
                pending,
                typeof chunk === "string"
                  ? new TextEncoder().encode(chunk)
                  : chunk,
              ),
          ),
        ),
        write: (data) => Effect.ignore(writer.write(data)),
        end: Scope.close(writing, Exit.void),
      } satisfies Attached;
    }),
    watchExit: Effect.fnUntraced(function* (id) {
      // Docker answers with its headers as soon as it is watching, and with the body once the
      // container is gone.
      const response = yield* HttpClient.withScope(client).post(
        `/containers/${id}/wait`,
        { urlParams: { condition: "removed" } },
      );
      return response.json.pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(ContainerWait200)),
        Effect.catchTags({
          HttpClientError: failed,
          SchemaError: ({ message }) =>
            new DockerFailed({
              call: `POST /containers/${id}/wait`,
              reason: message,
            }),
        }),
        Effect.flatMap(({ StatusCode, Error: error }) =>
          typeof error?.Message === "string" && error.Message !== ""
            ? new ContainerLost({ reason: error.Message })
            : Effect.succeed(StatusCode),
        ),
      );
    }),
    start: (id) =>
      answered(
        `POST /containers/${id}/start`,
        api.ContainerStart(id, undefined),
      ),
    kill: (id, signal) =>
      answered(
        `POST /containers/${id}/kill`,
        api.ContainerKill(id, { params: { signal } }),
      ).pipe(Effect.catchIf(notRunning, () => Effect.void)),
    remove: (id) =>
      answered(
        `DELETE /containers/${id}`,
        api.ContainerDelete(id, { params: { force: true } }),
      ).pipe(Effect.catchIf(absent, () => Effect.void)),
  });
});

/** The Docker that listens on `socketPath`. Each call has a connection of its own. */
export const layer = (
  socketPath: string,
): Layer.Layer<Docker, never, FileSystem.FileSystem> => {
  const agent = { socketPath, keepAlive: false };
  return Layer.effect(Docker, make(socketPath)).pipe(
    Layer.provide(layerNodeHttpOptions(agent)),
  );
};
