/**
 * `bun run recording`: holds the conversation with a bayma and says where it answers otherwise than
 * the recording does, or, with --write, records it.
 */
import { BunHttpServer, BunRuntime, BunServices } from "@effect/platform-bun";
import {
  Config,
  Console,
  Effect,
  FileSystem,
  Option,
  Path,
  Schema,
} from "effect";
import { Command, Flag } from "effect/cli";
import { HttpServer } from "effect/http";
import { ChildProcess } from "effect/process";

import { CELLS, PIXEL } from "./cells.ts";
import { COMMANDS, commandLine } from "./commands.ts";
import { firstSitting, secondSitting, surface } from "./conversation.ts";
import { differences } from "./differences.ts";
import { type Exchange, normal, type Places } from "./normal.ts";
import { serve } from "./server.ts";
import { collector, namesIn } from "./telemetry.ts";

type Json = Schema.Json;

/** bayma answers otherwise than it was recorded to. */
class AnswersOtherwise extends Schema.TaggedError<AnswersOtherwise>()(
  "AnswersOtherwise",
  { places: Schema.Number },
) {
  override get message(): string {
    return `bayma answers otherwise in ${this.places} places; where that is meant, record it again with --write`;
  }
}

/** How a bayma is started, whichever way it is had. */
interface Target {
  readonly command: (
    args: ReadonlyArray<string>,
    env: Readonly<Record<string, string>>,
  ) => ChildProcess.StandardCommand;
  readonly version: string;
}

/** A bayma in its image, its home a folder of this machine's at the same path. */
const inImage =
  (image: string, home: string, user: string): Target["command"] =>
  (args, env) =>
    ChildProcess.make("docker", [
      "run",
      "--interactive",
      "--rm",
      "--network=host",
      // What lets bayma snapshot its sessions' processes.
      "--cap-add=CHECKPOINT_RESTORE",
      "--cap-add=SYS_PTRACE",
      "--security-opt=seccomp=unconfined",
      `--user=${user}`,
      `--volume=${home}:${home}`,
      `--workdir=${home}`,
      ...Object.entries({ HOME: home, ...env }).map(
        ([name, value]) => `--env=${name}=${value}`,
      ),
      image,
      ...args,
    ]);

/** A bayma unpacked on this machine, as its image holds it. */
const unpacked =
  (root: string, home: string): Target["command"] =>
  (args, env) =>
    ChildProcess.make(
      "node",
      [
        "--no-memory-reducer",
        "--expose-gc",
        "--disable-warning=ExperimentalWarning",
        `${root}/bayma.js`,
        ...args,
      ],
      {
        cwd: home,
        extendEnv: false,
        env: {
          HOME: home,
          PATH: "/usr/local/bin:/usr/bin:/bin",
          LANG: "C.UTF-8",
          BAYMA_PAYLOAD_DIR: `${root}/payload`,
          ...env,
        },
      },
    );

const conversation = Effect.fn("conversation")(function* (
  target: Target["command"],
  home: string,
  runtimes: ReadonlyArray<string>,
) {
  const path = yield* Path.Path;
  const fs = yield* FileSystem.FileSystem;
  const pixel = Uint8Array.fromBase64(PIXEL);
  const { sent, answer } = yield* collector;
  yield* HttpServer.serveEffect(answer);
  const { address } = yield* HttpServer.HttpServer;
  const port = "port" in address ? address.port : 0;
  const telemetry = {
    OTEL_EXPORTER_OTLP_ENDPOINT: `http://127.0.0.1:${port}`,
    OTEL_EXPORTER_OTLP_PROTOCOL: "http/json",
    // Often enough that what a gauge reads while a session lives is sent.
    OTEL_METRIC_EXPORT_INTERVAL: "500",
    OTEL_METRIC_EXPORT_TIMEOUT: "500",
  };
  const serving = (state: string) =>
    serve(
      target(["mcp-stdio", "--state-dir", path.join(home, state)], telemetry),
    );

  const areas = new Map<string, Json>();
  const keep = (area: string, exchanges: ReadonlyArray<Exchange>) =>
    Effect.sync(() => {
      areas.set(
        area,
        exchanges.map(({ step, asked, answered }) => ({
          step,
          asked,
          answered,
        })),
      );
    });
  yield* Console.log("its command line");
  yield* keep(
    "commands",
    yield* commandLine(COMMANDS, (args) => target(args, {})),
  );
  yield* Console.log("its surface");
  yield* keep(
    "surface",
    yield* Effect.scoped(Effect.flatMap(serving("surface"), surface)),
  );
  for (const runtime of runtimes) {
    const cells = CELLS[runtime];
    if (cells === undefined) {
      continue;
    }
    yield* Console.log(runtime);
    const cwd = path.join(home, runtime);
    yield* fs.makeDirectory(cwd);
    yield* fs.writeFile(path.join(cwd, "pixel.png"), pixel);
    const state = `state-${runtime}`;
    const first = yield* Effect.scoped(
      Effect.flatMap(serving(state), (server) =>
        firstSitting(server, runtime, cells, cwd),
      ),
    );
    const second = yield* Effect.scoped(
      Effect.flatMap(serving(state), (server) =>
        secondSitting(server, first.session_id, cells),
      ),
    );
    yield* keep(runtime, [...first.exchanges, ...second]);
  }
  // What is said of every runtime is all there only once every one has been spoken with.
  if (runtimes.length === Object.keys(CELLS).length) {
    areas.set("telemetry", namesIn(yield* sent));
  }
  return areas;
});

const Recorded = Schema.fromJsonString(Schema.Json);

const main = Command.make(
  "recording",
  {
    image: Flag.String("image").pipe(
      Flag.withDescription("the image to start bayma from"),
      Flag.optional,
    ),
    unpacked: Flag.String("unpacked").pipe(
      Flag.withDescription("a folder that holds bayma.js and its payload"),
      Flag.withDefault("/opt/bayma"),
    ),
    version: Flag.String("bayma-version").pipe(
      Flag.withDescription("the version it is of"),
    ),
    user: Flag.String("user").pipe(
      Flag.withDescription("whom its image is run as, UID:GID"),
      Flag.withDefault("1000:1000"),
    ),
    runtime: Flag.String("runtime").pipe(
      Flag.withDescription("a runtime to speak with, every one unless given"),
      Flag.atLeast(0),
    ),
    write: Flag.Boolean("write").pipe(
      Flag.withDescription("record what it answers"),
      Flag.withDefault(false),
    ),
  },
  Effect.fnUntraced(function* (flags) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const temporary = yield* Config.String("TMPDIR").pipe(
      Config.withDefault("/tmp"),
    );
    const home = yield* fs.makeTempDirectoryScoped({
      directory: temporary,
      prefix: "recording-",
    });
    const recordings = yield* path.fromFileUrl(
      new URL("../recordings", import.meta.url),
    );
    const runtimes =
      flags.runtime.length > 0 ? flags.runtime : Object.keys(CELLS);
    const answered = yield* conversation(
      Option.match(flags.image, {
        onNone: () => unpacked(flags.unpacked, home),
        onSome: (image) => inImage(image, home, flags.user),
      }),
      home,
      runtimes,
    );
    const places: Places = [
      [home, "<home>"],
      [flags.version, "<version>"],
    ];
    const different = yield* Effect.forEach(
      answered,
      Effect.fnUntraced(function* ([area, value]) {
        const file = path.join(recordings, `${area}.json`);
        const now = normal(value, places);
        if (flags.write) {
          yield* fs.writeFileString(file, `${JSON.stringify(now, null, 2)}\n`);
          return [];
        }
        const was = yield* Effect.flatMap(
          fs.readFileString(file),
          Schema.decodeEffect(Recorded),
        );
        return differences(was, now, area);
      }),
    );
    const found = different.flat();
    yield* found.length === 0
      ? Console.log(flags.write ? "recorded" : "as recorded")
      : Effect.andThen(
          Console.log(found.join("\n")),
          new AnswersOtherwise({ places: found.length }),
        );
  }, Effect.scoped),
);

BunRuntime.runMain(
  Command.run(main, { version: "1" }).pipe(
    Effect.tapError((error) => Console.error(error.message)),
    Effect.provide([BunHttpServer.layer({ port: 0 }), BunServices.layer]),
  ),
  { disableErrorReporting: true },
);
