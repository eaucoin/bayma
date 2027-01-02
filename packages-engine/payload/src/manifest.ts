/** What a payload says of itself. */
import { RUNTIME_IDS, type RuntimeId } from "@bayma/model";
import { Schema } from "effect";

/** The file that says it, in the payload's directory. */
export const PAYLOAD_MANIFEST = "payload.json";

/** What each runtime is run with, as the variables it is given it in: its own paths, and the rest. */
const SUPPLIED: Record<
  RuntimeId,
  {
    readonly paths: ReadonlyArray<string>;
    readonly values: ReadonlyArray<string>;
  }
> = {
  bun: { paths: ["BAYMA_BUN_BIN"], values: [] },
  python: { paths: ["BAYMA_PYTHON_BIN"], values: [] },
  "dotnet-script": {
    paths: [
      "DOTNET_ROOT",
      "BAYMA_DOTNET_ROOT",
      "BAYMA_DOTNET_SCRIPT_BIN",
      "BAYMA_DOTNET_SCRIPT_LIB_DIR",
    ],
    values: [],
  },
  rust: {
    paths: [
      "BAYMA_RUST_HOST_BIN",
      "BAYMA_RUSTC_BIN",
      "BAYMA_CARGO_BIN",
      "BAYMA_RUST_SUPPORT_DIR",
      "BAYMA_RUST_CARGO_SEED_DIR",
    ],
    values: ["BAYMA_RUST_VERSION"],
  },
  c: { paths: ["BAYMA_C_HOST_BIN"], values: [] },
  cpp: { paths: ["BAYMA_CPP_HOST_BIN"], values: [] },
  lean: {
    paths: ["BAYMA_LEAN_HOST_BIN", "BAYMA_LAKE_BIN"],
    values: ["BAYMA_LEAN_VERSION"],
  },
  go: {
    paths: ["BAYMA_GO_HOST_BIN", "BAYMA_GO_BIN", "BAYMA_GO_CC"],
    values: [],
  },
};

const Variable = Schema.String.check(
  Schema.isPattern(/^[A-Za-z_][A-Za-z0-9_]*$/u),
);

/** A path in the payload, from a runtime's own directory. */
const Inside = Schema.NonEmptyString.check(
  Schema.makeFilter((path) =>
    path.includes("\0") || path.startsWith("/")
      ? "must be one nonempty relative payload path"
      : path.split("/").includes("..")
        ? "escapes the payload root"
        : undefined,
  ),
);

const RuntimePayload = Schema.Struct({
  /** Its directory, in the payload's. */
  root: Inside,
  env: Schema.Record(Variable, Schema.String),
  envPaths: Schema.Record(Variable, Inside),
  /** What is put before the paths each variable lists. */
  pathEnvPrepend: Schema.Record(
    Variable,
    Schema.NonEmptyArray(Inside).check(Schema.isUnique()),
  ),
  /** What it was made of: names of archives, and not variables. */
  pins: Schema.Record(Schema.String, Schema.String),
  /**
   * What its processes map of the payload and speak with the server as, digested as the payload was
   * assembled; none in a payload that does not say.
   */
  digest: Schema.optionalKey(Schema.String),
});
export type RuntimePayload = typeof RuntimePayload.Type;

const PayloadManifest = Schema.Struct({
  schemaVersion: Schema.Literal(1),
  version: Schema.String,
  platform: Schema.Literal("linux-x64"),
  runtimes: Schema.Struct({
    bun: RuntimePayload,
    python: RuntimePayload,
    "dotnet-script": RuntimePayload,
    rust: RuntimePayload,
    c: RuntimePayload,
    cpp: RuntimePayload,
    lean: RuntimePayload,
    go: RuntimePayload,
  }),
});
export type PayloadManifest = typeof PayloadManifest.Type;

/** What a manifest that reads as one still says wrong, if anything. */
const contradiction = ({ runtimes }: PayloadManifest): string | undefined => {
  const assigned = new Map<string, RuntimeId>();
  for (const id of RUNTIME_IDS) {
    const { env, envPaths, pathEnvPrepend } = runtimes[id];
    for (const [field, needed] of [
      ["envPaths", SUPPLIED[id].paths],
      ["env", SUPPLIED[id].values],
    ] as const) {
      const omitted = needed.find((name) => !(name in runtimes[id][field]));
      if (omitted !== undefined) {
        return `${id}.${field} omits ${omitted}`;
      }
    }
    if (!("PATH" in pathEnvPrepend)) {
      return `${id}.pathEnvPrepend omits PATH`;
    }
    for (const name of [...Object.keys(env), ...Object.keys(envPaths)]) {
      const other = assigned.get(name);
      if (other !== undefined) {
        return `${name} is assigned by both ${other} and ${id}`;
      }
      assigned.set(name, id);
    }
  }
  for (const id of RUNTIME_IDS) {
    const both = Object.keys(runtimes[id].pathEnvPrepend).find((name) =>
      assigned.has(name),
    );
    if (both !== undefined) {
      return `${both} is assigned by ${assigned.get(both)} and prepended by ${id}`;
    }
  }
  return undefined;
};

/** A manifest, as its file holds it. */
export const PayloadManifestFile = Schema.fromJsonString(
  PayloadManifest.check(Schema.makeFilter(contradiction)),
);
