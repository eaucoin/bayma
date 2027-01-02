/** That every script of the repository's records where its developer says, and that this is theirs. */
import { repository } from "@bayma/development";
import { expect, live } from "@bayma/testing";
import { Effect, FileSystem, Path, Schema } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

/** What the repository's file `name` says. */
const fileOf = (name: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    return yield* fs.readFileString(path.join(yield* repository, name));
  });

const Scripts = Schema.fromJsonString(
  Schema.Struct({ scripts: Schema.Record(Schema.String, Schema.String) }),
);

live(
  "every script is a command of the development command line, with otel.env loaded",
  Effect.gen(function* () {
    const { scripts } = yield* Effect.flatMap(
      fileOf("package.json"),
      Schema.decodeEffect(Scripts),
    );
    for (const script of Object.values(scripts)) {
      expect(script).toStartWith(
        "bun --env-file=otel.env packages-entrypoints/development/src/main.ts ",
      );
    }
  }),
);

live(
  "otel.env.example names only variables that are described, and gives none a value",
  Effect.gen(function* () {
    const described = yield* fileOf("packages-core/telemetry/src/settings.ts");
    const settings = (yield* fileOf("otel.env.example"))
      .split("\n")
      .filter((line) => line !== "" && !line.startsWith("#"));
    expect(settings.length).toBeGreaterThan(0);
    for (const setting of settings) {
      expect(setting).toMatch(/^OTEL_[A-Z_]+=$/u);
      const name = setting.slice(0, -1);
      const signal = /_(?:TRACES|METRICS|LOGS)_HEADERS$/u;
      expect(described).toContain(
        signal.test(name) ? "OTEL_EXPORTER_OTLP_*_HEADERS" : name,
      );
    }
  }),
);

live(
  "git keeps otel.env.example, and ignores otel.env",
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const ignored = yield* spawner.string(
      ChildProcess.make(
        "git",
        ["check-ignore", "otel.env", "otel.env.example"],
        {
          cwd: yield* repository,
        },
      ),
    );
    expect(ignored).toBe("otel.env\n");
  }),
);
