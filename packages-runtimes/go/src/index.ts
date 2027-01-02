/** Go, in a session run by bayma-go-host, which compiles each cell as a plugin and loads it. */
import {
  Cache,
  checkpointJson,
  execute,
  type Language,
  PROMPT,
  PROMPT_LINE,
  SPEC_VERSION,
} from "@bayma/languages";
import { JSON_CODEC } from "@bayma/model";
import { Payload } from "@bayma/payload";
import { Duration, Effect, FileSystem, Option, Path } from "effect";

export const go: Language = {
  runtimeId: "go",
  displayName: "Go",
  heading: "Go",
  description:
    "Runs Go as one package that grows a cell at a time, in a process that stays alive: each cell may hold imports, then declarations and statements in any order; its statements run once, and everything it declares, unexported names, fields, and methods included, stays live for later cells, while a name declared again replaces the old one. A cell ending in an expression returns its value. Any package may be imported, the session working directory's module among them; modules come through the Go module proxy, and a module's version is fixed once the session has loaded it. The first session on a machine compiles Go's standard library for its cells, once. Output written while no cell runs is dropped. An interrupt restarts the session. A panic in a goroutine a cell started ends the session's process, which is then started again from the session's checkpoint, losing the rest of its state, so recover in the goroutines a cell starts. Checkpointed recovery preserves explicit bayma_write_checkpoint(value) state as JSON, read back with bayma_read_checkpoint(&value). bayma_display_image(bytes) or bayma_display_image_file(path) shows the model a PNG, JPEG, GIF, or WebP image when the cell ends. The process keeps every cell's plugin loaded, a few MB each, for as long as it runs: once a cell has ended, one that has come to hold more memory of its own than the server's runtime memory budget past what it held as it started, 2 GiB unless the server is told otherwise, is started again from the session's checkpoint, and the next cell is told so.",
  checkpointCodecs: [JSON_CODEC],
  keepsOfEachCell: Option.some(
    "each cell's plugin loaded, which Go never unloads",
  ),
  probe: "40 + 2",
  profile: {
    command: Effect.fnUntraced(function* ({ scratchDir }) {
      const paths = yield* Path.Path;
      const { value } = yield* (yield* Payload).supplied("go");
      const cache = paths.join((yield* Cache).directory, "go");
      return {
        file: yield* value("BAYMA_GO_HOST_BIN"),
        args: [],
        env: {
          // Each host makes a module of its own there, and removes none: bayma does once the host has
          // ended and no save of the sandbox may map what it left.
          BAYMA_GO_SCRATCH_DIR: paths.join(scratchDir, "go"),
          // The host is built -trimpath, so it knows no GOROOT of its own; cells that read Go's own
          // packages through go/build or go/importer find them here.
          GOROOT: paths.dirname(paths.dirname(yield* value("BAYMA_GO_BIN"))),
          GOPATH: paths.join(cache, "path"),
          GOCACHE: paths.join(cache, "build"),
          GOENV: "off",
          GOTOOLCHAIN: "local",
          // Plugins must be built as the host was, wherever the payload is.
          GOFLAGS: "-trimpath -modcacherw",
          CGO_ENABLED: "1",
          // The payload's C compiler.
          CC: yield* value("BAYMA_GO_CC"),
          ZIG_GLOBAL_CACHE_DIR: paths.join(cache, "zig"),
          ZIG_LOCAL_CACHE_DIR: paths.join(cache, "zig"),
        },
      };
    }),
    prompt: PROMPT_LINE,
    // The host builds its first cell before it prompts, and the first on a machine compiles Go's
    // standard library for plugins.
    startup: Duration.minutes(2),
    // Nothing stops a goroutine from outside it.
    interrupt: "recycle",
    snapshots: true,
  },
  prompts: [PROMPT],
  submit: Effect.fnUntraced(function* (running, files, prefix) {
    const submission = {
      schema_version: SPEC_VERSION,
      event_prefix: prefix,
      code: running.code,
      durability_mode: running.durabilityMode,
      checkpoint_json: yield* checkpointJson("Go", running),
    };
    return yield* execute(files, submission);
  }),
  // Its modules, which it names <pid>-<random>, each holding the plugins it mapped.
  leftBehind: Effect.fnUntraced(function* (scratchDir, pid) {
    const fs = yield* FileSystem.FileSystem;
    const paths = yield* Path.Path;
    const modules = paths.join(scratchDir, "go");
    const names = yield* Effect.orElseSucceed(
      fs.readDirectory(modules),
      () => [],
    );
    return names.flatMap((name) =>
      name.startsWith(`${pid}-`) ? [paths.join(modules, name)] : [],
    );
  }),
};
