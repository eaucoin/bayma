import { existsSync, readFileSync, realpathSync } from "node:fs";
import { delimiter, isAbsolute, join, relative, resolve } from "node:path";
import { RUNTIME_IDS, type RuntimeId } from "./id.ts";
import type { PlatformId } from "./platform.ts";

/**
 * The payload manifest and the environment it resolves to. Every runtime is
 * run from the payload: the resolver drops the host's own toolchain
 * redirects, so a machine cannot point a bundled runtime somewhere else, and
 * bayma's own telemetry settings, so code in a REPL session never exports
 * where bayma does.
 */

export const PAYLOAD_MANIFEST = "payload.json";

export interface PayloadRuntime {
  root: string;
  env: Record<string, string>;
  envPaths: Record<string, string>;
  pathEnvPrepend: Record<string, string[]>;
  pins: Record<string, string>;
  /**
   * What its processes map of the payload and speak with the server as
   * (runtime-digest.ts), digested as the payload was assembled; none in a
   * payload that does not say.
   */
  digest?: string;
}

export interface PayloadManifest {
  schemaVersion: number;
  version: string;
  platform: PlatformId;
  runtimes: Record<RuntimeId, PayloadRuntime>;
}

const ENVIRONMENT_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** Every variable each runtime's transport needs the payload to supply. */
const REQUIRED_ENV_PATHS: Record<RuntimeId, readonly string[]> = {
  bun: ["BAYMA_BUN_BIN"],
  python: ["BAYMA_PYTHON_BIN"],
  "dotnet-script": [
    "DOTNET_ROOT",
    "BAYMA_DOTNET_ROOT",
    "BAYMA_DOTNET_SCRIPT_BIN",
    "BAYMA_DOTNET_SCRIPT_LIB_DIR",
  ],
  rust: [
    "BAYMA_RUST_HOST_BIN",
    "BAYMA_RUSTC_BIN",
    "BAYMA_CARGO_BIN",
    "BAYMA_RUST_SUPPORT_DIR",
    "BAYMA_RUST_CARGO_SEED_DIR",
  ],
  c: ["BAYMA_C_HOST_BIN"],
  cpp: ["BAYMA_CPP_HOST_BIN"],
  lean: ["BAYMA_LEAN_HOST_BIN", "BAYMA_LAKE_BIN"],
  go: ["BAYMA_GO_HOST_BIN", "BAYMA_GO_BIN", "BAYMA_GO_CC"],
};

/** Host variables that would redirect a runtime away from its payload. */
const HOST_RUNTIME_REDIRECTS = new Set([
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

/** bayma's own telemetry settings, read once as it starts (telemetry/config.ts). */
function isTelemetrySetting(name: string): boolean {
  return (
    name.startsWith("OTEL_") || name === "TRACEPARENT" || name === "TRACESTATE"
  );
}

/** What tunes the process the server is alone (Dockerfile), no runtime of a session's. */
const SERVER_TUNING = new Set(["BUN_IDLE_GC_SECONDS"]);

function isHostRuntimeRedirect(name: string): boolean {
  return (
    HOST_RUNTIME_REDIRECTS.has(name) ||
    (name.startsWith("BAYMA_") && name !== "BAYMA_PAYLOAD_DIR") ||
    /^CARGO_TARGET_.+_(?:LINKER|RUNNER|RUSTFLAGS)$/.test(name)
  );
}

function fail(message: string): never {
  throw new Error(`invalid bayma payload: ${message}`);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function escapesRoot(relation: string): boolean {
  return (
    relation === ".." || relation.startsWith(`..${"/"}`) || isAbsolute(relation)
  );
}

/**
 * A manifest path inside the payload, as its text says it, refusing one that
 * escapes it: what it names is not looked at.
 */
function lexicalPayloadPath(
  payloadRoot: string,
  runtimeRoot: string,
  relativePath: string,
  label: string,
): string {
  if (
    typeof relativePath !== "string" ||
    relativePath.length === 0 ||
    relativePath.includes("\0") ||
    isAbsolute(relativePath)
  ) {
    fail(`${label} must be one nonempty relative payload path`);
  }
  // Checked before joining, because joining would collapse the escape away.
  if (relativePath.split("/").includes(".."))
    fail(`${label} escapes the payload root`);
  const lexicalPath = resolve(payloadRoot, runtimeRoot, relativePath);
  if (escapesRoot(relative(payloadRoot, lexicalPath)))
    fail(`${label} escapes the payload root`);
  return lexicalPath;
}

/**
 * The physical path of a manifest path, `lexicalPath`, refusing one that does
 * not exist in the payload or resolves outside it.
 */
function physicalPayloadPath(
  payloadRoot: string,
  lexicalPath: string,
  label: string,
): string {
  if (!existsSync(lexicalPath)) fail(`${label} does not exist in the payload`);
  const physicalPath = realpathSync(lexicalPath);
  if (escapesRoot(relative(payloadRoot, physicalPath)))
    fail(`${label} resolves outside the payload root`);
  return physicalPath;
}

function parseStringRecord(
  value: unknown,
  label: string,
): Record<string, string> {
  if (value === undefined) return {};
  if (!isRecord(value)) fail(`${label} must be an object`);
  for (const [name, field] of Object.entries(value)) {
    if (!ENVIRONMENT_NAME.test(name) || typeof field !== "string")
      fail(`${label}.${name} must be a string environment value`);
  }
  return value as Record<string, string>;
}

function parsePathListRecord(
  value: unknown,
  label: string,
): Record<string, string[]> {
  if (value === undefined) return {};
  if (!isRecord(value)) fail(`${label} must be an object`);
  for (const [name, field] of Object.entries(value)) {
    if (
      !ENVIRONMENT_NAME.test(name) ||
      !Array.isArray(field) ||
      field.length === 0 ||
      field.some((entry) => typeof entry !== "string" || entry.length === 0) ||
      new Set(field).size !== field.length
    ) {
      fail(`${label}.${name} must be a nonempty list of unique payload paths`);
    }
  }
  return value as Record<string, string[]>;
}

/** Pins record what produced the payload; they name archives, not variables. */
function parsePins(value: unknown, label: string): Record<string, string> {
  if (value === undefined) return {};
  if (!isRecord(value)) fail(`${label} must be an object`);
  for (const [name, field] of Object.entries(value)) {
    if (typeof field !== "string") fail(`${label}.${name} must be a string`);
  }
  return value as Record<string, string>;
}

function parseRuntime(runtimeId: RuntimeId, value: unknown): PayloadRuntime {
  if (!isRecord(value) || typeof value.root !== "string" || !value.root)
    fail(`${runtimeId} must name its root directory`);
  const env = parseStringRecord(value.env, `${runtimeId}.env`);
  const envPaths = parseStringRecord(value.envPaths, `${runtimeId}.envPaths`);
  const pathEnvPrepend = parsePathListRecord(
    value.pathEnvPrepend,
    `${runtimeId}.pathEnvPrepend`,
  );
  const names = [
    ...Object.keys(env),
    ...Object.keys(envPaths),
    ...Object.keys(pathEnvPrepend),
  ];
  if (new Set(names).size !== names.length)
    fail(`${runtimeId} assigns one environment variable more than once`);
  for (const required of REQUIRED_ENV_PATHS[runtimeId]) {
    if (!(required in envPaths))
      fail(`${runtimeId}.envPaths omits ${required}`);
  }
  if (!pathEnvPrepend.PATH) fail(`${runtimeId}.pathEnvPrepend omits PATH`);
  if (value.digest !== undefined && typeof value.digest !== "string")
    fail(`${runtimeId}.digest must be a string`);
  return {
    root: value.root,
    env,
    envPaths,
    pathEnvPrepend,
    pins: parsePins(value.pins, `${runtimeId}.pins`),
    ...(value.digest === undefined ? {} : { digest: value.digest }),
  };
}

export function readPayloadManifest(payloadRoot: string): PayloadManifest {
  let value: unknown;
  try {
    value = JSON.parse(
      readFileSync(join(payloadRoot, PAYLOAD_MANIFEST), "utf8"),
    );
  } catch (error) {
    fail(error instanceof Error ? error.message : String(error));
  }
  if (!isRecord(value) || !isRecord(value.runtimes))
    fail("manifest must describe its runtimes");
  const runtimes = value.runtimes;
  if (
    Object.keys(runtimes).length !== RUNTIME_IDS.length ||
    !RUNTIME_IDS.every((runtimeId) => Object.hasOwn(runtimes, runtimeId))
  ) {
    fail(`manifest must contain exactly ${RUNTIME_IDS.join(", ")}`);
  }
  return {
    schemaVersion: Number(value.schemaVersion),
    version: String(value.version),
    platform: value.platform as PlatformId,
    runtimes: Object.fromEntries(
      RUNTIME_IDS.map((runtimeId) => [
        runtimeId,
        parseRuntime(runtimeId, runtimes[runtimeId]),
      ]),
    ) as Record<RuntimeId, PayloadRuntime>,
  };
}

function assertDisjointAuthorities(
  runtimes: Record<RuntimeId, PayloadRuntime>,
): void {
  const exact = new Map<string, RuntimeId>();
  const prepend = new Map<string, RuntimeId>();
  for (const runtimeId of RUNTIME_IDS) {
    const runtime = runtimes[runtimeId];
    for (const name of [
      ...Object.keys(runtime.env),
      ...Object.keys(runtime.envPaths),
    ]) {
      if (exact.has(name))
        fail(`${name} is assigned by both ${exact.get(name)} and ${runtimeId}`);
      exact.set(name, runtimeId);
    }
    for (const name of Object.keys(runtime.pathEnvPrepend))
      prepend.set(name, runtimeId);
  }
  for (const [name, runtimeId] of exact) {
    if (prepend.has(name))
      fail(
        `${name} is assigned by ${runtimeId} and prepended by ${prepend.get(name)}`,
      );
  }
}

/**
 * The environment every runtime in `payloadRoot` runs with. A runtime's own
 * paths (its envPaths) are given as the manifest says them, inside the payload,
 * none of what they name looked at: each runtime's are checked, and given as
 * they physically are, as it first runs (preparePayloadRuntime). A host that
 * serves the payload's files lazily, as an image's snapshotter can, may copy
 * each whole as it is first looked up, so a server that looked at every
 * runtime's binaries as it starts would wait on all of them, in sessions of
 * one. Its PATH directories are given as they physically are.
 */
export function resolvePayloadEnvironment(
  payloadRoot: string,
  base: Readonly<Record<string, string | undefined>> = process.env,
): Record<string, string> {
  const root = realpathSync(resolve(payloadRoot));
  return environmentOf(root, readPayloadManifest(root), base);
}

function environmentOf(
  root: string,
  manifest: PayloadManifest,
  base: Readonly<Record<string, string | undefined>>,
): Record<string, string> {
  assertDisjointAuthorities(manifest.runtimes);
  const env: Record<string, string> = Object.fromEntries(
    Object.entries(base).filter(
      (entry): entry is [string, string] =>
        entry[1] !== undefined &&
        !isHostRuntimeRedirect(entry[0]) &&
        !isTelemetrySetting(entry[0]) &&
        !SERVER_TUNING.has(entry[0]),
    ),
  );
  const prepends = new Map<string, string[]>();
  for (const runtimeId of RUNTIME_IDS) {
    const runtime = manifest.runtimes[runtimeId];
    Object.assign(env, runtime.env);
    for (const [name, relativePath] of Object.entries(runtime.envPaths)) {
      env[name] = lexicalPayloadPath(
        root,
        runtime.root,
        relativePath,
        `${runtimeId}.envPaths.${name}`,
      );
    }
    for (const [name, entries] of Object.entries(runtime.pathEnvPrepend)) {
      const resolved = entries.map((entry, index) => {
        const label = `${runtimeId}.pathEnvPrepend.${name}[${index}]`;
        return physicalPayloadPath(
          root,
          lexicalPayloadPath(root, runtime.root, entry, label),
          label,
        );
      });
      prepends.set(name, [...(prepends.get(name) ?? []), ...resolved]);
    }
  }
  // Payload directories precede the host's own, in manifest order.
  for (const [name, entries] of prepends) {
    const existing = (env[name] ?? "").split(delimiter).filter(Boolean);
    env[name] = [...new Set([...entries, ...existing])].join(delimiter);
  }
  return env;
}

/**
 * A value the payload's environment supplies, such as a runtime's executable:
 * runtimes run what the payload brings, never what PATH happens to find.
 */
export function payloadValue(name: string): string {
  const value = process.env[name];
  if (!value)
    throw new Error(`${name} is not set; the payload is not resolved`);
  return value;
}

/**
 * The payload this process put its environment from, and the runtimes whose
 * own paths it has checked since.
 */
let applied:
  | { root: string; manifest: PayloadManifest; prepared: Set<RuntimeId> }
  | undefined;

/** Put the payload's environment into this process, for the adapters to read. */
export function applyPayloadEnvironment(payloadRoot: string): void {
  const root = realpathSync(resolve(payloadRoot));
  const manifest = readPayloadManifest(root);
  const resolved = environmentOf(root, manifest, process.env);
  for (const name of Object.keys(process.env)) {
    if (!(name in resolved)) delete process.env[name];
  }
  Object.assign(process.env, resolved);
  applied = { root, manifest, prepared: new Set() };
}

/** The digest of runtime `runtimeId` in the payload this process put its environment from, where it says one. */
export function payloadRuntimeDigest(runtimeId: RuntimeId): string | undefined {
  return applied?.manifest.runtimes[runtimeId].digest;
}

/**
 * Readies runtime `runtimeId` to run from the payload this process put its
 * environment from, once, as it first runs: each of its own paths (its
 * envPaths) must exist in the payload and resolve inside it, failing as the
 * payload is refused otherwise, and is put into this process's environment as
 * it physically is. Nothing where no payload was applied.
 */
export function preparePayloadRuntime(runtimeId: RuntimeId): void {
  if (!applied || applied.prepared.has(runtimeId)) return;
  const { root, manifest, prepared } = applied;
  const runtime = manifest.runtimes[runtimeId];
  const physical = Object.fromEntries(
    Object.entries(runtime.envPaths).map(([name, relativePath]) => {
      const label = `${runtimeId}.envPaths.${name}`;
      return [
        name,
        physicalPayloadPath(
          root,
          lexicalPayloadPath(root, runtime.root, relativePath, label),
          label,
        ),
      ];
    }),
  );
  Object.assign(process.env, physical);
  prepared.add(runtimeId);
}
