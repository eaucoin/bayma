/**
 * Where bayma keeps things on this machine, by the rules it follows in its container: each XDG
 * base directory set, else HOME's default for it. The container is given HOME, which is mounted at
 * its own path, and each XDG base directory set here, so these are the places bayma there uses too.
 */
import { Effect, Path, Schema } from "effect";

import { type Environment, Invocation } from "./invocation.ts";

const XDG_DIRECTORIES = [
  "XDG_DATA_HOME",
  "XDG_STATE_HOME",
  "XDG_CACHE_HOME",
] as const;
type XdgDirectory = (typeof XDG_DIRECTORIES)[number];

/** An XDG base directory is where bayma's container cannot reach it, as only HOME is mounted. */
export class OutsideHome extends Schema.TaggedError<OutsideHome>()(
  "OutsideHome",
  { variable: Schema.String, value: Schema.String, home: Schema.String },
) {
  override get message(): string {
    return `${this.variable} is ${this.value}, outside HOME (${this.home}), the one directory bayma's container is given: unset it, or set it to a directory under HOME`;
  }
}

/** The XDG base directories `env` sets, each within HOME. One set to nothing is unset. */
const xdgDirectories = Effect.fnUntraced(function* (
  home: string,
  env: Environment,
) {
  const path = yield* Path.Path;
  const set: Partial<Record<XdgDirectory, string>> = {};
  for (const variable of XDG_DIRECTORIES) {
    const value = env[variable];
    if (value === undefined || value === "") {
      continue;
    }
    const within = path.relative(home, value);
    yield* !path.isAbsolute(value) ||
    within === ".." ||
    within.startsWith(`..${path.sep}`)
      ? new OutsideHome({ variable, value, home })
      : Effect.void;
    set[variable] = value;
  }
  return set;
});

/** bayma's places for whoever runs this. */
export const places = Effect.gen(function* () {
  const path = yield* Path.Path;
  const { home, env } = yield* Invocation;
  const set = yield* xdgDirectories(home, env);
  const root = (variable: XdgDirectory, fallback: string): string =>
    path.join(set[variable] ?? path.join(home, fallback), "bayma");
  const data = root("XDG_DATA_HOME", ".local/share");
  const toolbelt = path.join(data, "toolbelt");
  const commands = path.join(data, "cli");
  return {
    /** What tells bayma's container where its places are. */
    environment: { HOME: home, ...set },
    /** What bayma keeps for good: the toolbelt, and the commands installed. */
    data,
    /** REPL sessions' state: a directory for each directory a server launched from. */
    state: root("XDG_STATE_HOME", ".local/state"),
    /** What bayma can make again, and may be deleted at any time. */
    cache: root("XDG_CACHE_HOME", ".cache"),
    /** Where the image installs the toolbelt bundled with bayma. */
    toolbelt,
    /** The file there that says which version of bayma it is of. */
    toolbeltVersion: path.join(toolbelt, ".bayma-toolbelt-version"),
    /** Where each version of this command that is installed is, by its version. */
    commands,
    /** The command of `version` that MCP clients launch. */
    command: (version: string): string => path.join(commands, version, "bayma"),
  };
});
export type Places = Effect.Success<typeof places>;
