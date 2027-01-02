/** Sends what is exported where it goes. */
import { failureMessage } from "@bayma/core/failure";
import { type NoToken, readTokenFile } from "@bayma/core/token-file";
import { BAYMA_VERSION } from "@bayma/core/version";
import {
  HttpAgent,
  makeAgent,
  makeNodeHttp,
} from "@effect/platform-node/NodeHttpClient";
import {
  Clock,
  Console,
  Duration,
  Effect,
  FileSystem,
  Option,
  type PlatformError,
  Random,
  Ref,
  Result,
  Schema,
  type Scope,
  Stream,
} from "effect";
import { Headers, type HttpBody, HttpClientRequest } from "effect/http";

import {
  type Destination,
  type DiagnosticLevel,
  DIAGNOSTICS,
} from "./settings.ts";

/** Tells the operator of the exporters' own troubles, as far down as they ask to be told. */
export type Diagnose = (
  level: DiagnosticLevel,
  message: string,
) => Effect.Effect<void>;

export const say = (message: string): Effect.Effect<void> =>
  Console.error(`bayma: telemetry: ${message}`);

/** Tells what is no less grave than `least`, where anything is told. */
export const diagnoseFrom =
  (least: Option.Option<DiagnosticLevel>): Diagnose =>
  (level, message) =>
    Option.exists(
      least,
      (each) => DIAGNOSTICS.indexOf(level) <= DIAGNOSTICS.indexOf(each),
    )
      ? say(message)
      : Effect.void;

/** Whom an export is from, where its backend asks. */
export interface Bearer {
  /** The token's header: none where none could be read, and nothing is to be exported. */
  readonly headers: Effect.Effect<
    Option.Option<Readonly<Record<string, string>>>
  >;
  readonly reread: Effect.Effect<void>;
}

/** The bearer where no file holds its token: the exports carry what the environment says. */
export const noBearer: Bearer = {
  headers: Effect.succeed(Option.some({})),
  reread: Effect.void,
};

/**
 * The bearer of the token `file` holds, read now, as the server starts, and again only as it is
 * restored, perhaps for another host with a token of its own: never as an export goes, as a file
 * open as the sandbox is saved must be as it was when the sandbox is restored, which a host
 * rewriting the token for the restore would refuse it for. That none can be read then is said, once
 * until one is.
 */
export const makeBearer = (
  file: string,
): Effect.Effect<
  Bearer,
  NoToken | PlatformError.PlatformError,
  FileSystem.FileSystem
> =>
  Effect.gen(function* () {
    const read = readTokenFile(file, "the telemetry bearer token").pipe(
      Effect.provideService(
        FileSystem.FileSystem,
        yield* FileSystem.FileSystem,
      ),
    );
    const token = yield* Ref.make(Option.some(yield* read));
    return {
      headers: Effect.map(
        Ref.get(token),
        Option.map((held) => ({ authorization: `Bearer ${held}` })),
      ),
      reread: Effect.matchEffect(read, {
        onSuccess: (held) => Ref.set(token, Option.some(held)),
        onFailure: (error) =>
          Ref.getAndSet(token, Option.none()).pipe(
            Effect.flatMap(
              Option.match({
                onNone: () => Effect.void,
                onSome: () => say(`not exported: ${failureMessage(error)}`),
              }),
            ),
          ),
      }),
    };
  });

export interface Sender {
  /** Sends an export, again where it may yet be taken: whether it was. */
  readonly send: (body: HttpBody.HttpBody) => Effect.Effect<boolean>;
  /** Ends every connection kept: what is being sent over one is sent again over another. */
  readonly disconnect: Effect.Effect<void>;
}

/** Why an export was not taken, and how long the backend asks to be left for. */
class NotTaken extends Schema.TaggedError<NotTaken>()("NotTaken", {
  reason: Schema.String,
  /** Whether it may be taken yet. */
  passing: Schema.Boolean,
  after: Schema.OptionFromUndefinedOr(Schema.DurationFromMillis),
}) {
  override get message(): string {
    return this.reason;
  }
}

const PASSING_STATUSES = new Set([429, 502, 503, 504]);
const RETRIES = 5;

/** How long to wait before the `retry`th retry: longer each time, and not as long as any other. */
const backoff = (retry: number): Effect.Effect<Duration.Duration> =>
  Effect.map(Random.nextBetween(0.8, 1.2), (jitter) =>
    Duration.millis(Math.min(1000 * 1.5 ** retry * jitter, 5000)),
  );

/** How long `headers` ask to be left for. */
const askedFor = (
  headers: Headers.Headers,
): Effect.Effect<Option.Option<Duration.Duration>> =>
  Effect.map(Clock.currentTimeMillis, (now) =>
    Option.fromUndefinedOr(headers["retry-after"]).pipe(
      Option.flatMap((value) =>
        Result.getSuccess(Headers.parseRetryAfter(value)),
      ),
      Option.map((after) => Headers.retryAfterDelay(after, now)),
    ),
  );

/** A file TLS is made with, as it is read once: what cannot be is left out, and told. */
const tlsFile = (
  file: Option.Option<string>,
  what: string,
  diagnose: Diagnose,
): Effect.Effect<Option.Option<string>, never, FileSystem.FileSystem> =>
  Option.match(file, {
    onNone: () => Effect.succeedNone,
    onSome: (path) =>
      FileSystem.FileSystem.pipe(
        Effect.flatMap((files) => files.readFileString(path)),
        Effect.tapError(() => diagnose("WARN", `Failed to read ${what} file`)),
        Effect.option,
      ),
  });

/** What sends to `destination`, over connections it keeps, in `bearer`'s name. */
export const makeSender = (
  signal: string,
  destination: Destination,
  bearer: Bearer,
  diagnose: Diagnose,
): Effect.Effect<Sender, never, FileSystem.FileSystem | Scope.Scope> =>
  Effect.gen(function* () {
    const { tls, timeout } = destination;
    const ca = yield* tlsFile(tls.ca, "root certificate", diagnose);
    const cert = yield* tlsFile(tls.cert, "client certificate chain", diagnose);
    const key = yield* tlsFile(
      tls.key,
      "client certificate private key",
      diagnose,
    );
    const agent = yield* makeAgent({
      keepAlive: true,
      ca: Option.getOrUndefined(ca),
      cert: Option.getOrUndefined(cert),
      key: Option.getOrUndefined(key),
    });
    const client = yield* Effect.provideService(makeNodeHttp, HttpAgent, agent);

    const attempt = (
      request: HttpClientRequest.HttpClientRequest,
    ): Effect.Effect<void, NotTaken> =>
      client.execute(request).pipe(
        Effect.mapError(
          (error) =>
            new NotTaken({
              reason: failureMessage(error),
              passing: true,
              after: Option.none(),
            }),
        ),
        Effect.tap(({ stream }) =>
          // Read to its end, the response leaves its connection for the next.
          Effect.ignore(Stream.runDrain(stream)),
        ),
        Effect.flatMap(({ status, headers }) =>
          status >= 200 && status < 300
            ? Effect.void
            : Effect.flatMap(askedFor(headers), (after) =>
                Effect.fail(
                  new NotTaken({
                    reason: `the backend answered ${status}`,
                    passing: PASSING_STATUSES.has(status),
                    after,
                  }),
                ),
              ),
        ),
      );
    const attemptFrom = (
      request: HttpClientRequest.HttpClientRequest,
      retry: number,
    ): Effect.Effect<void, NotTaken> =>
      Effect.catch(attempt(request), (error) =>
        error.passing && retry < RETRIES
          ? Option.match(error.after, {
              onNone: () => backoff(retry),
              onSome: Effect.succeed,
            }).pipe(
              Effect.flatMap(Effect.sleep),
              Effect.andThen(attemptFrom(request, retry + 1)),
            )
          : Effect.fail(error),
      );

    return {
      send: (body) =>
        Effect.gen(function* () {
          const from = yield* bearer.headers;
          if (Option.isNone(from)) {
            return false;
          }
          const plain = HttpClientRequest.post(destination.url, {
            headers: {
              "user-agent": `bayma/${BAYMA_VERSION}`,
              ...destination.headers,
              ...from.value,
            },
            body,
          });
          const request = destination.gzip
            ? yield* HttpClientRequest.compressBody(plain, "gzip")
            : plain;
          return yield* attemptFrom(request, 0).pipe(
            Effect.as(true),
            Effect.timeoutOrElse({
              duration: timeout,
              orElse: () =>
                Effect.fail(
                  new NotTaken({
                    reason: `no answer within ${Duration.format(timeout)}`,
                    passing: false,
                    after: Option.none(),
                  }),
                ),
            }),
            Effect.catch((error) =>
              Effect.as(
                diagnose("ERROR", `${signal} not exported: ${error.message}`),
                false,
              ),
            ),
          );
        }).pipe(Effect.withTracerEnabled(false)),
      disconnect: Effect.sync(() => {
        agent.http.destroy();
        agent.https.destroy();
      }),
    };
  });
