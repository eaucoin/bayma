/** Each command, and where what it makes is: dist/, of what is left in .work/. */
import {
  developmentCommand,
  repository,
  runToSuccess,
} from "@bayma/development";
import { generateCommand } from "@bayma/generate";
import { assemblePayload, buildImage } from "@bayma/image";
import { buildCommand, buildServer, pin } from "@bayma/programs";
import { recordingCommand } from "@bayma/recording";
import { staticCommand } from "@bayma/static";
import {
  ensureToolchains,
  provision,
  provisionRecord,
  pullToolchains,
  Workshop,
} from "@bayma/toolchains";
import { Config, Console, Effect, Layer, Path } from "effect";
import { Argument, Command, Flag } from "effect/cli";
import { FetchHttpClient } from "effect/http";

import { testCommand } from "./tests.ts";

/** Where what is built is. */
const dist = Effect.gen(function* () {
  const path = yield* Path.Path;
  return path.join(yield* repository, "dist");
});

/** Where toolchains are made, and what they are downloaded with. */
const making = Layer.merge(
  FetchHttpClient.layer,
  Layer.effect(
    Workshop,
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const here = yield* repository;
      return { repository: here, work: path.join(here, ".work") };
    }),
  ),
);

/** Says what became of each toolchain. */
const sayEach = (each: ReadonlyArray<readonly [string, string]>) =>
  Console.log(each.map(([name, what]) => `${name}: ${what}`).join("\n"));

const buildCommands = [
  developmentCommand(
    "build",
    "Compile the server, and the bayma command's package, into dist",
    {},
    Effect.fnUntraced(function* () {
      const into = yield* dist;
      yield* Console.log(`built ${yield* buildServer(into)}`);
      yield* Console.log(`built ${yield* buildCommand(into)}`);
    }),
  ),
  developmentCommand(
    "pin",
    "Pin the bayma command to the image of a digest, as a release does once it has pushed the image",
    { digest: Argument.String("digest") },
    ({ digest }) =>
      Effect.flatMap(pin(digest), (file) =>
        Console.log(`pinned ${digest} in ${file}`),
      ),
  ),
  developmentCommand(
    "provision",
    "Download, prove and build every pinned toolchain, into .work",
    {},
    () =>
      Effect.flatMap(provision, ({ payloads }) =>
        sayEach(Object.entries(payloads).map(([id, { root }]) => [id, root])),
      ).pipe(Effect.provide(making)),
  ),
  Command.make("toolchains").pipe(
    Command.withDescription(
      "The toolchains' images on GitHub's container registry",
    ),
    Command.withSubcommands([
      developmentCommand(
        "pull",
        "Restore every toolchain into .work from its image, as provision leaves them; fails, making none, where an image is missing",
        {},
        () =>
          Effect.flatMap(pullToolchains, sayEach).pipe(Effect.provide(making)),
      ),
      developmentCommand(
        "ensure",
        "Push an image of every toolchain the registry lacks, made with those it has, and prune each one's older versions; GITHUB_TOKEN writes them",
        {},
        () =>
          Config.Redacted("GITHUB_TOKEN").pipe(
            Effect.flatMap(ensureToolchains),
            Effect.flatMap(sayEach),
            Effect.provide(making),
          ),
      ),
    ]),
  ),
  developmentCommand(
    "payload",
    "Assemble dist/payload of what is provisioned",
    {},
    () =>
      Effect.gen(function* () {
        const record = yield* provisionRecord;
        yield* Console.log(yield* assemblePayload(yield* dist, record));
      }).pipe(Effect.provide(making)),
  ),
  developmentCommand(
    "image",
    "Build and tag the image of dist and the Dockerfile",
    {},
    Effect.fnUntraced(function* () {
      const tags = yield* buildImage(yield* dist);
      yield* Console.log(tags.join("\n"));
    }),
  ),
] as const;

const formatCommand = developmentCommand(
  "format",
  "Format the repository",
  {
    check: Flag.Boolean("check").pipe(
      Flag.withDescription("Change nothing, and fail where something would"),
      Flag.withDefault(false),
    ),
  },
  Effect.fnUntraced(function* ({ check }) {
    yield* runToSuccess(
      ["bun", "fmt", "--no-script", ...(check ? ["--check"] : [])],
      { cwd: yield* repository, shown: true },
    );
  }),
);

/** All of them. */
export const developmentCommands = Command.make("bun run").pipe(
  Command.withDescription(
    "Develops bayma. Each command records OpenTelemetry traces, metrics and logs where the environment, or otel.env, says where to: see otel.env.example",
  ),
  Command.withSubcommands([
    ...buildCommands,
    testCommand,
    staticCommand,
    generateCommand,
    recordingCommand,
    formatCommand,
  ]),
);
