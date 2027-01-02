/** What Go's host is run with and told, and what it leaves. */
import { Cache } from "@bayma/languages";
import {
  inManifest,
  inPayload,
  machine,
  PREFIX,
  running,
  submitted,
} from "@bayma/languages/testing";
import { expect, live } from "@bayma/testing";
import { Effect, FileSystem, Option } from "effect";

import { go } from "../src/index.ts";

live(
  "it runs with the payload's Go and C compiler, and what they build is cached",
  Effect.gen(function* () {
    const { directory } = yield* Cache;
    const { file, args, env } = yield* go.profile.command({
      sessionId: "sess_1",
      cwd: "/",
      scratchDir: "/scratch",
    });
    expect({ file, args }).toEqual({
      file: yield* inPayload("go", "bin/bayma-go-host"),
      args: [],
    });
    expect(env).toEqual({
      BAYMA_GO_SCRATCH_DIR: "/scratch/go",
      GOROOT: yield* inPayload("go", "go"),
      GOPATH: `${directory}/go/path`,
      GOCACHE: `${directory}/go/build`,
      GOENV: "off",
      GOTOOLCHAIN: "local",
      GOFLAGS: "-trimpath -modcacherw",
      CGO_ENABLED: "1",
      CC: yield* inPayload("go", "bin/cc"),
      ZIG_GLOBAL_CACHE_DIR: `${directory}/go/zig`,
      ZIG_LOCAL_CACHE_DIR: `${directory}/go/zig`,
    });
  }).pipe(Effect.provide(machine)),
);

live(
  "its host is told the code and its checkpoint's JSON",
  Effect.gen(function* () {
    const { told } = yield* submitted(go, running("42", inManifest("go", 41)));
    expect(told).toEqual(
      Option.some({
        schema_version: 1,
        event_prefix: PREFIX,
        code: "42",
        durability_mode: "checkpointed",
        checkpoint_json: "41",
      }),
    );
  }).pipe(Effect.provide(machine)),
);

const left = (scratchDir: string) =>
  go.leftBehind === undefined
    ? Effect.succeed(["it is not asked"])
    : go.leftBehind(scratchDir, 12);

live(
  "one that ended left the modules it named for its PID, and no other's",
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const scratch = yield* fs.makeTempDirectoryScoped();
    for (const name of ["12-one", "12-two", "123-other", "builds"]) {
      yield* fs.makeDirectory(`${scratch}/go/${name}`, { recursive: true });
    }
    expect((yield* left(scratch)).toSorted()).toEqual([
      `${scratch}/go/12-one`,
      `${scratch}/go/12-two`,
    ]);
    expect(yield* left(`${scratch}/none`)).toEqual([]);
  }).pipe(Effect.provide(machine)),
);
