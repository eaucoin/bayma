import { MANIFEST, writePayload } from "@bayma/payload/testing";
import { expect, live } from "@bayma/testing";
import { Effect, FileSystem, Option, Path } from "effect";

import {
  digestOfFiles,
  layer,
  Payload,
  PAYLOAD_MANIFEST,
  payloadDirectory,
  type PayloadManifest,
  type RuntimePayload,
} from "../src/index.ts";

type Runtimes = PayloadManifest["runtimes"];

/** The manifest, `changed` of its runtimes. */
const saying = (changed: Partial<Runtimes>): PayloadManifest => ({
  ...MANIFEST,
  runtimes: { ...MANIFEST.runtimes, ...changed },
});

const of = (
  id: keyof Runtimes,
  changed: Partial<RuntimePayload>,
): Partial<Runtimes> => ({ [id]: { ...MANIFEST.runtimes[id], ...changed } });

/** A payload of `manifest` in a directory that ends with the test, and its files. */
const written = (manifest: PayloadManifest = MANIFEST) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const paths = yield* Path.Path;
    const root = yield* Effect.flatMap(
      fs.makeTempDirectoryScoped(),
      (directory) => fs.realPath(directory),
    );
    const payload = paths.join(root, "payload");
    yield* fs.makeDirectory(payload);
    yield* writePayload(payload, manifest);
    return {
      payload,
      at: (...names: ReadonlyArray<string>) => paths.join(payload, ...names),
      beside: (name: string) => paths.join(root, name),
      fs,
    };
  });

const opened = (
  directory: string,
  base: Readonly<Record<string, string>> = { PATH: "/usr/bin" },
) => Effect.provide(Payload, layer(directory, base));

const refusalOf = (manifest: PayloadManifest) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const directory = yield* fs.makeTempDirectoryScoped();
    yield* fs.writeFileString(
      `${directory}/${PAYLOAD_MANIFEST}`,
      JSON.stringify(manifest),
    );
    const { message } = yield* Effect.flip(opened(directory));
    return message;
  });

live(
  "every runtime runs with the payload's own, before the host's, and nothing of the host's that would redirect it",
  Effect.gen(function* () {
    const { payload, at } = yield* written();
    const { environment } = yield* opened(payload, {
      PATH: "/usr/bin",
      HOME: "/home/someone",
      LD_LIBRARY_PATH: "/opt/lib",
      BAYMA_PAYLOAD_DIR: payload,
      BAYMA_BUN_BIN: "/usr/local/bin/bun",
      BAYMA_STATE_DIR: "/state",
      CARGO_HOME: "/opt/cargo",
      CARGO_TARGET_X86_64_UNKNOWN_LINUX_GNU_LINKER: "lld",
      GOFLAGS: "-mod=vendor",
      LEAN_PATH: "/opt/lean/lib",
      PYTHONHOME: "/opt/python",
      RUSTUP_TOOLCHAIN: "nightly",
    });
    expect(environment).toEqual({
      HOME: "/home/someone",
      LD_LIBRARY_PATH: "/opt/lib",
      BAYMA_PAYLOAD_DIR: payload,
      BAYMA_BUN_BIN: at("bun", "bun"),
      BAYMA_PYTHON_BIN: at("python", "bin", "python3"),
      DOTNET_ROOT: at("dotnet-script"),
      BAYMA_DOTNET_ROOT: at("dotnet-script"),
      BAYMA_DOTNET_SCRIPT_BIN: at("dotnet-script", "tools", "dotnet-script"),
      BAYMA_DOTNET_SCRIPT_LIB_DIR: at("dotnet-script", "lib"),
      BAYMA_RUST_VERSION: "1.97.1",
      BAYMA_RUST_HOST_BIN: at("rust", "host", "bayma-rust-host"),
      BAYMA_RUSTC_BIN: at("rust", "toolchain", "bin", "rustc"),
      BAYMA_CARGO_BIN: at("rust", "toolchain", "bin", "cargo"),
      BAYMA_RUST_SUPPORT_DIR: at("rust", "support"),
      BAYMA_RUST_CARGO_SEED_DIR: `${at("rust", "cargo-seed")}/`,
      BAYMA_C_HOST_BIN: at("clang", "bin", "bayma-cpp-host"),
      BAYMA_CPP_HOST_BIN: at("clang", "bin", "bayma-cpp-host"),
      BAYMA_LEAN_VERSION: "4.34.0",
      BAYMA_LEAN_HOST_BIN: at("lean", "bin", "bayma-lean-host"),
      BAYMA_LAKE_BIN: at("lean", "bin", "lake"),
      BAYMA_GO_HOST_BIN: at("go", "bin", "bayma-go-host"),
      BAYMA_GO_BIN: at("go", "go", "bin", "go"),
      BAYMA_GO_CC: at("go", "bin", "cc"),
      PATH: [
        at("bun"),
        at("python", "bin"),
        at("dotnet-script"),
        at("rust", "toolchain", "bin"),
        at("clang", "bin"),
        at("lean", "bin"),
        at("go", "go", "bin"),
        "/usr/bin",
      ].join(":"),
    });
  }),
);

live(
  "nor with bayma's telemetry settings, nor what tunes its server alone",
  Effect.gen(function* () {
    const { payload } = yield* written();
    const settings = {
      OTEL_EXPORTER_OTLP_ENDPOINT: "http://collector:4318",
      OTEL_EXPORTER_OTLP_HEADERS: "authorization=Bearer%20secret",
      TRACEPARENT: "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01",
      TRACESTATE: "vendor=value",
      BUN_IDLE_GC_SECONDS: "0",
    };
    const { environment } = yield* opened(payload, settings);
    expect(Object.keys(settings).filter((name) => name in environment)).toEqual(
      [],
    );
  }),
);

live(
  "a runtime's own files are looked at as it first runs, once, and given as they physically are",
  Effect.gen(function* () {
    const { payload, at, fs } = yield* written();
    yield* fs.rename(at("bun", "bun"), at("bun", "bun-1.5.0"));
    yield* fs.symlink("bun-1.5.0", at("bun", "bun"));
    const { environment, supplied } = yield* opened(payload);
    expect(environment["BAYMA_BUN_BIN"]).toBe(at("bun", "bun"));

    const bun = yield* supplied("bun");
    expect(yield* bun.value("BAYMA_BUN_BIN")).toBe(at("bun", "bun-1.5.0"));
    expect(bun.variables).toEqual({ BAYMA_BUN_BIN: at("bun", "bun-1.5.0") });

    yield* fs.remove(at("bun", "bun-1.5.0"));
    const again = yield* supplied("bun");
    expect(again.variables).toEqual(bun.variables);
  }),
);

live(
  "one whose files are not in the payload, or lead out of it, is refused as it runs, and looked at again as it next does",
  Effect.gen(function* () {
    const { payload, at, beside, fs } = yield* written();
    yield* fs.remove(at("lean", "bin", "bayma-lean-host"));
    yield* fs.writeFileString(beside("elsewhere"), "");
    yield* fs.remove(at("go", "bin", "bayma-go-host"));
    yield* fs.symlink(beside("elsewhere"), at("go", "bin", "bayma-go-host"));

    const { supplied } = yield* opened(payload);
    const lean = yield* Effect.flip(supplied("lean"));
    expect(lean.message).toBe(
      "invalid bayma payload: lean.envPaths.BAYMA_LEAN_HOST_BIN does not exist in the payload",
    );
    const go = yield* Effect.flip(supplied("go"));
    expect(go.message).toBe(
      "invalid bayma payload: go.envPaths.BAYMA_GO_HOST_BIN resolves outside the payload root",
    );

    yield* fs.writeFileString(at("lean", "bin", "bayma-lean-host"), "");
    const { value } = yield* supplied("lean");
    expect(yield* value("BAYMA_LEAN_HOST_BIN")).toBe(
      at("lean", "bin", "bayma-lean-host"),
    );
    const unknown = yield* Effect.flip(value("BAYMA_GO_BIN"));
    expect(unknown.message).toBe(
      "invalid bayma payload: lean is supplied no BAYMA_GO_BIN",
    );
  }),
);

live(
  "a manifest that says what cannot be is refused, as what it says",
  Effect.gen(function* () {
    const { envPaths } = MANIFEST.runtimes.rust;
    const { BAYMA_RUST_SUPPORT_DIR: _, ...lacking } = envPaths;
    const wrong: ReadonlyArray<readonly [Partial<Runtimes>, string]> = [
      [
        of("bun", { envPaths: { BAYMA_BUN_BIN: "../python/bin/python3" } }),
        "escapes the payload root",
      ],
      [
        of("bun", { envPaths: { BAYMA_BUN_BIN: "/usr/bin/bun" } }),
        "must be one nonempty relative payload path",
      ],
      [
        of("python", { env: { BAYMA_RUST_VERSION: "1.0.0" } }),
        "BAYMA_RUST_VERSION is assigned by both python and rust",
      ],
      [
        of("python", { env: { PATH: "/bin" } }),
        "PATH is assigned by python and prepended by bun",
      ],
      [
        of("rust", { envPaths: lacking }),
        "rust.envPaths omits BAYMA_RUST_SUPPORT_DIR",
      ],
      [of("lean", { env: {} }), "lean.env omits BAYMA_LEAN_VERSION"],
      [of("go", { pathEnvPrepend: {} }), "go.pathEnvPrepend omits PATH"],
    ];
    for (const [changed, why] of wrong) {
      const refusal = yield* refusalOf(saying(changed));
      expect(refusal).toStartWith("invalid bayma payload: ");
      expect(refusal).toContain(why);
    }
  }),
);

live(
  "a runtime's digest is what the manifest says, where it says one",
  Effect.gen(function* () {
    const { payload } = yield* written(
      saying({ ...of("bun", { digest: "ab" }), ...of("go", { digest: "" }) }),
    );
    const { digest } = yield* opened(payload);
    expect([digest("bun"), digest("go"), digest("c")]).toEqual([
      Option.some("ab"),
      Option.none(),
      Option.none(),
    ]);
  }),
);

live(
  "the payload is the one BAYMA_PAYLOAD_DIR names, which must hold one",
  Effect.gen(function* () {
    const { payload, beside } = yield* written();
    expect(yield* payloadDirectory({ BAYMA_PAYLOAD_DIR: payload })).toBe(
      payload,
    );
    const unnamed = yield* Effect.flip(payloadDirectory({}));
    expect(unnamed.message).toStartWith("BAYMA_PAYLOAD_DIR is not set");
    const empty = yield* Effect.flip(
      payloadDirectory({ BAYMA_PAYLOAD_DIR: beside("empty") }),
    );
    expect(empty.message).toBe(
      `BAYMA_PAYLOAD_DIR holds no payload.json: ${beside("empty")}`,
    );
  }),
);

live(
  "files are digested as what they hold, where, what of them is a program and where links lead, and not as when they were made",
  Effect.gen(function* () {
    const { beside, fs } = yield* written();
    const tree = (name: string) =>
      Effect.gen(function* () {
        yield* fs.makeDirectory(beside(name));
        yield* fs.writeFileString(beside(`${name}/a`), "a");
        yield* fs.symlink("a", beside(`${name}/link`));
        return beside(name);
      });
    const [one, two] = [yield* tree("one"), yield* tree("two")];
    const digest = yield* digestOfFiles([one]);
    yield* fs.utimes(beside("two/a"), 0, 0);
    expect(yield* digestOfFiles([two])).toBe(digest);
    expect(yield* digestOfFiles([one, two])).not.toBe(digest);
    yield* fs.chmod(beside("two/a"), 0o755);
    const program = yield* digestOfFiles([two]);
    expect(program).not.toBe(digest);
    yield* fs.chmod(beside("two/a"), 0o644);
    yield* fs.remove(beside("two/link"));
    yield* fs.symlink("b", beside("two/link"));
    expect([digest, program]).not.toContain(yield* digestOfFiles([two]));
  }),
);
