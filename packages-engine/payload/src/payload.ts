/** The payload bayma runs from, and what each runtime is run with from it. */
import { RUNTIME_IDS, type RuntimeId } from "@bayma/model";
import {
  Context,
  Effect,
  FileSystem,
  Layer,
  Option,
  Path,
  type PlatformError,
  Schema,
} from "effect";

import { PayloadInvalid, PayloadMissing } from "./errors.ts";
import {
  PAYLOAD_MANIFEST,
  type PayloadManifest,
  PayloadManifestFile,
  type RuntimePayload,
} from "./manifest.ts";

/** Variables, as a process is given them. */
type Variables = Readonly<Record<string, string | undefined>>;

/** What of the host's own would have a runtime run something else than the payload's. */
const REDIRECTS: ReadonlySet<string> = new Set([
  "BUN_INSTALL",
  "BUN_INSTALL_BIN",
  "CARGO_BUILD_RUSTC",
  "CARGO_BUILD_RUSTC_WRAPPER",
  "CARGO_BUILD_RUSTC_WORKSPACE_WRAPPER",
  "CARGO_BUILD_RUSTDOC",
  "CARGO_BUILD_RUSTDOCFLAGS",
  "CARGO_BUILD_RUSTFLAGS",
  "CARGO_BUILD_TARGET",
  "CARGO_BUILD_TARGET_DIR",
  "CARGO_ENCODED_RUSTFLAGS",
  "CARGO_HOME",
  "CARGO_TARGET_DIR",
  "DOTNET_MULTILEVEL_LOOKUP",
  "DOTNET_ROOT",
  "DOTNET_ROOT_X64",
  "ELAN_HOME",
  "ELAN_TOOLCHAIN",
  "GOBIN",
  "GOCACHE",
  "GOENV",
  "GOEXPERIMENT",
  "GOFLAGS",
  "GOMODCACHE",
  "GOPATH",
  "GOROOT",
  "GOTOOLCHAIN",
  "LAKE",
  "LAKE_HOME",
  "LEAN",
  "LEAN_CC",
  "LEAN_PATH",
  "LEAN_SRC_PATH",
  "LEAN_SYSROOT",
  "PYTHONHOME",
  "PYTHONPATH",
  "RUSTC",
  "RUSTC_BOOTSTRAP",
  "RUSTC_WORKSPACE_WRAPPER",
  "RUSTC_WRAPPER",
  "RUSTDOC",
  "RUSTDOCFLAGS",
  "RUSTFLAGS",
  "RUSTUP_HOME",
  "RUSTUP_TOOLCHAIN",
  "RUST_SRC_PATH",
  "VIRTUAL_ENV",
]);

/**
 * What is not a runtime's to see of the server's variables: what would redirect it, bayma's own
 * telemetry settings, for code in a session never to export where bayma does, and what tunes the
 * process the server alone is.
 */
const isKeptBack = (name: string): boolean =>
  REDIRECTS.has(name) ||
  (name.startsWith("BAYMA_") && name !== "BAYMA_PAYLOAD_DIR") ||
  /^CARGO_TARGET_.+_(?:LINKER|RUNNER|RUSTFLAGS)$/u.test(name) ||
  name.startsWith("OTEL_") ||
  name === "TRACEPARENT" ||
  name === "TRACESTATE" ||
  name === "BUN_IDLE_GC_SECONDS";

/** What a runtime is run with. */
export interface Supplied {
  /** All of it, as the variables it is given it in. */
  readonly variables: Readonly<Record<string, string>>;
  /** What it is given in the variable `name`. */
  readonly value: (name: string) => Effect.Effect<string, PayloadInvalid>;
}

export class Payload extends Context.Service<
  Payload,
  {
    /** Its directory, as it physically is. */
    readonly directory: string;
    /**
     * What every runtime runs with. Each's own paths are where the manifest says they are, none of
     * what they name looked at: a host that serves the payload's files lazily, as an image's
     * snapshotter can, may copy each whole as it is first looked up, so a server that looked at every
     * runtime's as it starts would wait on all of them, in sessions of one.
     */
    readonly environment: Readonly<Record<string, string>>;
    /** What a process snapshot of the runtime needs the same to restore, digested, where it says. */
    readonly digest: (id: RuntimeId) => Option.Option<string>;
    /**
     * What the runtime is run with: each path, which must be in the payload and lead nowhere out of
     * it, as it physically is. They are looked at once, as it first runs; one refused is looked at
     * again as it next does.
     */
    readonly supplied: (
      id: RuntimeId,
    ) => Effect.Effect<Supplied, PayloadInvalid>;
  }
>()("@bayma/payload/Payload") {}

const invalid = (reason: string) => new PayloadInvalid({ reason });

/** Where the manifest's `path` of `runtime` leads, which must be in the payload at `root`. */
const physical = Effect.fnUntraced(function* (
  root: string,
  runtime: RuntimePayload,
  path: string,
  label: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const paths = yield* Path.Path;
  const found = yield* fs
    .realPath(paths.join(root, runtime.root, path))
    .pipe(
      Effect.mapError(() => invalid(`${label} does not exist in the payload`)),
    );
  return found === root || found.startsWith(`${root}/`)
    ? found
    : yield* invalid(`${label} resolves outside the payload root`);
});

/** What every runtime of the payload at `root` runs with, of what the server runs with. */
const environmentOf = Effect.fnUntraced(function* (
  root: string,
  { runtimes }: PayloadManifest,
  base: Variables,
) {
  const paths = yield* Path.Path;
  const environment = new Map<string, string>();
  for (const [name, value] of Object.entries(base)) {
    if (value !== undefined && !isKeptBack(name)) {
      environment.set(name, value);
    }
  }
  const first = new Map<string, ReadonlyArray<string>>();
  for (const id of RUNTIME_IDS) {
    const runtime = runtimes[id];
    for (const [name, value] of Object.entries(runtime.env)) {
      environment.set(name, value);
    }
    for (const [name, path] of Object.entries(runtime.envPaths)) {
      environment.set(name, paths.join(root, runtime.root, path));
    }
    for (const [name, entries] of Object.entries(runtime.pathEnvPrepend)) {
      const found = yield* Effect.forEach(entries, (entry, index) =>
        physical(
          root,
          runtime,
          entry,
          `${id}.pathEnvPrepend.${name}[${index}]`,
        ),
      );
      first.set(name, [...(first.get(name) ?? []), ...found]);
    }
  }
  // The payload's directories come before the host's own, in the manifest's order.
  for (const [name, entries] of first) {
    const after = (environment.get(name) ?? "")
      .split(":")
      .filter((entry) => entry !== "");
    environment.set(name, [...new Set([...entries, ...after])].join(":"));
  }
  return Object.fromEntries(environment);
});

const make = Effect.fnUntraced(function* (directory: string, base: Variables) {
  const fs = yield* FileSystem.FileSystem;
  const paths = yield* Path.Path;
  const services = yield* Effect.context<FileSystem.FileSystem | Path.Path>();
  const root = yield* fs
    .realPath(paths.resolve(directory))
    .pipe(Effect.mapError(({ message }) => invalid(message)));
  const manifest = yield* fs
    .readFileString(paths.join(root, PAYLOAD_MANIFEST))
    .pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(PayloadManifestFile)),
      Effect.mapError(({ message }) => invalid(message)),
    );
  const suppliedTo = new Map<RuntimeId, Supplied>();

  const look = (id: RuntimeId) =>
    Effect.gen(function* () {
      const runtime = manifest.runtimes[id];
      const found = yield* Effect.forEach(
        Object.entries(runtime.envPaths),
        ([name, path]) =>
          Effect.map(
            physical(root, runtime, path, `${id}.envPaths.${name}`),
            (at) => [name, at] as const,
          ),
      );
      const values = new Map([...Object.entries(runtime.env), ...found]);
      const supplied: Supplied = {
        variables: Object.fromEntries(values),
        value: (name) =>
          Effect.fromNullishOr(values.get(name)).pipe(
            Effect.mapError(() => invalid(`${id} is supplied no ${name}`)),
          ),
      };
      suppliedTo.set(id, supplied);
      return supplied;
    }).pipe(Effect.provideContext(services));

  return Payload.of({
    directory: root,
    environment: yield* environmentOf(root, manifest, base),
    digest: (id) =>
      Option.filter(
        Option.fromUndefinedOr(manifest.runtimes[id].digest),
        (digest) => digest !== "",
      ),
    supplied: (id) =>
      Effect.suspend(() => {
        const known = suppliedTo.get(id);
        return known === undefined ? look(id) : Effect.succeed(known);
      }),
  });
});

/** The payload in `directory`, for a server that runs with `base`. */
export const layer = (
  directory: string,
  base: Variables,
): Layer.Layer<Payload, PayloadInvalid, FileSystem.FileSystem | Path.Path> =>
  Layer.effect(Payload, make(directory, base));

/** The directory `base` names as the payload's, which must hold one. */
export const payloadDirectory = Effect.fnUntraced(function* (base: Variables) {
  const fs = yield* FileSystem.FileSystem;
  const paths = yield* Path.Path;
  const directory = Option.filter(
    Option.fromUndefinedOr(base["BAYMA_PAYLOAD_DIR"]),
    (named) => named !== "",
  );
  if (Option.isNone(directory)) {
    return yield* new PayloadMissing({ directory });
  }
  const holds = yield* Effect.orElseSucceed(
    fs.exists(paths.join(directory.value, PAYLOAD_MANIFEST)),
    () => false,
  );
  return holds ? directory.value : yield* new PayloadMissing({ directory });
});

/**
 * The digest of the files `roots`, each a file or a tree of them: what they hold, their links, and
 * what of them is a program, and not when they were made.
 */
export const digestOfFiles = Effect.fnUntraced(function* (
  roots: ReadonlyArray<string>,
) {
  const fs = yield* FileSystem.FileSystem;
  const paths = yield* Path.Path;
  const digested = new Bun.CryptoHasher("sha256");
  const say = (...line: ReadonlyArray<string>) =>
    Effect.sync(() => {
      digested.update(`${JSON.stringify(line)}\n`);
    });

  const visit = (
    path: string,
    name: string,
  ): Effect.Effect<void, PlatformError.PlatformError> =>
    Effect.gen(function* () {
      const link = yield* Effect.option(fs.readLink(path));
      if (Option.isSome(link)) {
        return yield* say(name, "link", link.value);
      }
      const { type, mode } = yield* fs.stat(path);
      if (type === "Directory") {
        for (const child of (yield* fs.readDirectory(path)).toSorted()) {
          yield* visit(paths.join(path, child), `${name}/${child}`);
        }
        return undefined;
      }
      return yield* say(
        name,
        (mode & 0o100) === 0 ? "file" : "program",
        Bun.CryptoHasher.hash("sha256", yield* fs.readFile(path), "hex"),
      );
    });

  for (const [index, root] of roots.entries()) {
    yield* visit(root, String(index));
  }
  return digested.digest("hex");
});
