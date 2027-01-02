/** The commands of bayma's server, and the status or the signal each ends with. */
import { type Ending, endings } from "@bayma/core";
import { failureDetail, failureMessage } from "@bayma/core/failure";
import { parseOptions, UsageError } from "@bayma/core/options";
import { readTokenFile } from "@bayma/core/token-file";
import { BAYMA_VERSION } from "@bayma/core/version";
import { Cache } from "@bayma/languages";
import {
  layer as payloadLayer,
  Payload,
  payloadDirectory,
} from "@bayma/payload";
import { layer as cgroupLayer } from "@bayma/process";
import { layer as sandboxLayer } from "@bayma/sandbox";
import {
  layer as telemetryLayer,
  layerOperator,
  logEvent,
  report,
} from "@bayma/telemetry";
import { installToolbelt, ToolbeltNotInstalled } from "@bayma/toolbelt";
import {
  Array as Arr,
  Cause,
  Console,
  Effect,
  Layer,
  Option,
  Queue,
  Runtime,
  Schema,
} from "effect";

import { doctor } from "./doctor.ts";
import { snapshotterOn } from "./engine.ts";
import { LANGUAGES } from "./languages.ts";
import { Own } from "./own.ts";
import { placesOf } from "./places.ts";
import { serveHttp, serveStdio } from "./serving.ts";
import { httpSettings, runtimeNamed, stdioSettings } from "./settings.ts";
import { USAGE } from "./usage.ts";

/** What a command ends with: a status, or the signal it was told to end by. */
type End = Ending | number;

/** The command ended with a status that is no success, and has said why. */
export class Exited extends Schema.TaggedError<Exited>()("Exited", {
  status: Schema.Int,
}) {
  override readonly [Runtime.errorExitCode] = this.status;
  override readonly [Runtime.errorReported] = false;
}

/**
 * Work of bayma's, with its telemetry as the environment configures it, which carries the token
 * `bearerTokenFile` holds, where one is given.
 */
const recorded = <E, R>(
  work: Effect.Effect<End, E, R>,
  bearerTokenFile: Option.Option<string> = Option.none(),
) =>
  Effect.flatMap(Own, ({ env }) =>
    work.pipe(
      Effect.tapCause((cause) =>
        logEvent("Error", failureDetail(Cause.squash(cause)), {}),
      ),
      Effect.provide([cgroupLayer(), sandboxLayer, layerOperator]),
      Effect.scoped,
      Effect.provide(
        telemetryLayer({
          environment: env,
          attributes: {
            "service.name": "bayma",
            "service.version": BAYMA_VERSION,
            "service.instance.id": crypto.randomUUID(),
          },
          bearerTokenFile,
        }),
      ),
    ),
  );

/** Work that runs from the payload, in its environment. */
const fromPayload = <A, E, R>(work: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const own = yield* Own;
    const places = yield* placesOf(own.env, own.home);
    const payload = payloadLayer(yield* payloadDirectory(own.env), own.env);
    return yield* Effect.gen(function* () {
      yield* own.runWith((yield* Payload).environment);
      return yield* work;
    }).pipe(
      Effect.provide([
        payload,
        Layer.succeed(Cache, { directory: places.cache }),
      ]),
    );
  });

/** Installs the toolbelt: stopped by a signal, it removes what it assembled, then ends of that. */
const installing = Effect.gen(function* () {
  const own = yield* Own;
  const { toolbelt } = yield* placesOf(own.env, own.home);
  const payload = yield* payloadDirectory(own.env);
  const signals = yield* endings;
  const ended = yield* Effect.raceFirst(
    Effect.mapError(
      installToolbelt(payload, toolbelt),
      ({ reason }) =>
        new ToolbeltNotInstalled({
          reason: `installing the toolbelt at ${toolbelt} failed: ${reason}`,
        }),
    ),
    Queue.take(signals),
  );
  if (ended === false) {
    yield* report(`bayma: the toolbelt at ${toolbelt} is current`, {}, "Info");
  }
  return typeof ended === "boolean" ? 0 : ended;
});

const doctoring = Effect.fnUntraced(function* (args: ReadonlyArray<string>) {
  const own = yield* Own;
  const given = yield* parseOptions(args, [
    "--runtime",
    "--cwd",
    "--state-dir",
    "--format",
  ]);
  const format = given.get("--format") ?? "text";
  if (format !== "text" && format !== "json") {
    return yield* new UsageError({ reason: "--format must be text or json" });
  }
  const requested = given.get("--runtime") ?? "all";
  const runtimeId =
    requested === "all" ? undefined : yield* runtimeNamed(requested);
  const languages = LANGUAGES.filter(
    (each) => runtimeId === undefined || each.runtimeId === runtimeId,
  );
  return yield* recorded(
    Effect.gen(function* () {
      // Unlike a server, doctor finishes with the toolbelt installed, so an image built by running it
      // carries the toolbelt in place.
      const { toolbelt } = yield* placesOf(own.env, own.home);
      yield* installToolbelt(yield* payloadDirectory(own.env), toolbelt);
      yield* fromPayload(
        Effect.flatMap(snapshotterOn(own.env["PATH"] ?? ""), (snapshotter) =>
          doctor({
            languages: Arr.isArrayNonEmpty(languages) ? languages : LANGUAGES,
            cwd: given.get("--cwd") ?? own.cwd,
            stateDir: Option.fromUndefinedOr(given.get("--state-dir")),
            format,
            snapshotter,
          }),
        ),
      );
      return 0;
    }),
  );
});

const said = (line: string, status = 0) => Effect.as(Console.log(line), status);

/** Does what `args` ask. */
const command = ([name = "help", ...args]: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    if (["version", "--version", "-V"].includes(name)) {
      yield* parseOptions(args, []);
      return yield* said(BAYMA_VERSION);
    }
    if (["help", "--help", "-h"].includes(name)) {
      yield* parseOptions(args, []);
      return yield* said(USAGE);
    }
    if (name === "mcp-stdio") {
      const settings = yield* stdioSettings(args);
      return yield* recorded(fromPayload(serveStdio(settings)));
    }
    if (name === "mcp-http") {
      const settings = yield* httpSettings(args);
      const { http, telemetryTokenFile } = settings;
      // Each is read once now, so that no server starts with a token it cannot use.
      for (const [file, token] of [
        [telemetryTokenFile, "telemetry bearer token"],
        [http.tokenFile, "MCP HTTP bearer token"],
      ] as const) {
        yield* Option.match(file, {
          onNone: () => Effect.void,
          onSome: (path) => readTokenFile(path, token),
        });
      }
      return yield* recorded(
        fromPayload(serveHttp(settings)),
        telemetryTokenFile,
      );
    }
    if (name === "doctor") {
      return yield* doctoring(args);
    }
    if (name === "install-toolbelt") {
      yield* parseOptions(args, []);
      return yield* recorded(installing);
    }
    return yield* said(USAGE, 2);
  });

/** Runs bayma's server with `args`, saying on stderr why it failed. */
export const server = (args: ReadonlyArray<string>) =>
  command(args).pipe(
    Effect.catchCause((cause) =>
      Effect.as(
        Console.error(
          Cause.hasDies(cause)
            ? Cause.pretty(cause)
            : `Error: ${failureMessage(Cause.squash(cause))}`,
        ),
        1,
      ),
    ),
    Effect.flatMap((end: End) => {
      if (typeof end === "string") {
        return Effect.flatMap(Own, ({ endBy }) => endBy(end));
      }
      return end === 0 ? Effect.void : Effect.fail(new Exited({ status: end }));
    }),
    Effect.provide(Own.layer),
  );
