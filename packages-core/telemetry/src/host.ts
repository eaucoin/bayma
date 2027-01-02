/** What process this is, and on what machine, as OpenTelemetry's conventions name it. */
// eslint-disable-next-line no-restricted-imports -- the machine's name and user are the system's to say
import { arch, hostname, userInfo } from "node:os";
// eslint-disable-next-line no-restricted-imports -- what the process was started as is its own to say
import process from "node:process";

import { Array as Arr, Effect, FileSystem, Option } from "effect";

export type Attributes = Readonly<
  Record<string, string | number | boolean | ReadonlyArray<string>>
>;

/** The names the conventions have for architectures Node names otherwise. */
const ARCHITECTURES: Readonly<Record<string, string>> = {
  arm: "arm32",
  ppc: "ppc32",
  x64: "amd64",
};

const MACHINE_ID_FILES = ["/etc/machine-id", "/var/lib/dbus/machine-id"];

/** The attributes of the resource everything this process exports is of. */
export const processAttributes: Effect.Effect<
  Attributes,
  never,
  FileSystem.FileSystem
> = Effect.gen(function* () {
  const files = yield* FileSystem.FileSystem;
  const machineId = yield* Effect.option(
    Effect.firstSuccessOf(
      MACHINE_ID_FILES.map((file) => files.readFileString(file)),
    ),
  );
  // A process may run as a user no name is known of.
  const owner = yield* Effect.option(Effect.try(() => userInfo().username));
  const command = Arr.get(process.argv, 1);
  return {
    "host.name": hostname(),
    "host.arch": ARCHITECTURES[arch()] ?? arch(),
    ...Option.match(machineId, {
      onNone: () => ({}),
      onSome: (id) => ({ "host.id": id.trim() }),
    }),
    "process.pid": process.pid,
    "process.executable.name": process.title,
    "process.executable.path": process.execPath,
    "process.command_args": [
      ...process.argv.slice(0, 1),
      ...process.execArgv,
      ...process.argv.slice(1),
    ],
    ...Option.match(command, {
      onNone: () => ({}),
      onSome: (path) => ({ "process.command": path }),
    }),
    ...Option.match(owner, {
      onNone: () => ({}),
      onSome: (name) => ({ "process.owner": name }),
    }),
    "process.runtime.name": "nodejs",
    "process.runtime.version": process.versions.node,
    "process.runtime.description": "Node.js",
  };
});
