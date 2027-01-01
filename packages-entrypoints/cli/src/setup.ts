/**
 * Setting bayma up, or up again at another version: its image, the toolbelt bundled with it, its
 * doctor's verdict, and this command installed where MCP clients launch it from, registered with
 * those found here.
 */
import { Docker } from "@bayma/docker";
import { Effect, FileSystem, Option, Path, Schema } from "effect";

import {
  findExecutable,
  type Launched,
  MCP_CLIENTS,
  register,
  SERVER_NAME,
} from "./clients.ts";
import { ensureImage, image } from "./image.ts";
import { Invocation } from "./invocation.ts";
import { launch } from "./launch.ts";
import { type Places, places } from "./paths.ts";
import { VERSION } from "./release.ts";
import { say } from "./say.ts";

/** The image's toolbelt could not be installed. */
export class ToolbeltFailed extends Schema.TaggedError<ToolbeltFailed>()(
  "ToolbeltFailed",
  { status: Schema.Int },
) {
  override get message(): string {
    return `bayma install-toolbelt failed with status ${this.status}, as it says above; bayma is not registered`;
  }
}

/** Copies this command's program to where MCP clients launch it from. */
const install = Effect.fn("install")(function* (to: Places) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { program } = yield* Invocation;
  const target = to.command(VERSION);
  yield* fs.makeDirectory(path.dirname(target), { recursive: true });
  // Copied beside it and renamed into place, so that a client starting now never runs half of it.
  yield* Effect.scoped(
    Effect.gen(function* () {
      const staging = yield* fs.makeTempDirectoryScoped({
        directory: path.dirname(target),
        prefix: ".installing-",
      });
      const copy = path.join(staging, "bayma");
      yield* fs.copyFile(program, copy);
      yield* fs.chmod(copy, 0o755);
      yield* fs.rename(copy, target);
    }),
  );
  return target;
});

/** The versions of this command installed here, in order. */
export const installedVersions = Effect.fnUntraced(function* (at: Places) {
  const fs = yield* FileSystem.FileSystem;
  return (yield* fs.exists(at.commands))
    ? (yield* fs.readDirectory(at.commands)).toSorted()
    : [];
});

/**
 * `init`, or `upgrade`: sets bayma up at this version, and returns whether every client there is
 * took it. It fails where bayma cannot run here at all; a runtime the doctor finds broken leaves
 * the others to use, so that bayma is registered all the same, with a warning last.
 */
export const setUp = Effect.fn("setUp")(function* (upgrade: boolean) {
  const here = yield* places;
  if (upgrade) {
    const others = (yield* installedVersions(here)).filter(
      (version) => version !== VERSION,
    );
    yield* say(
      `Upgrading to bayma ${VERSION}${others.length > 0 ? ` from ${others.join(", ")}` : ""}. MCP clients running now keep their bayma until they restart; once they do, a REPL session another version snapshotted is resumed live where its runtime is the same in both versions, and otherwise restored from its checkpoints, as its next cell's notice then says.`,
    );
  }
  const wanted = yield* image;
  const docker = yield* Docker;
  yield* say(
    `Docker ${(yield* docker.version).Version} answers at ${docker.socketPath}`,
  );

  yield* wanted.pinned
    ? say(`pulling bayma ${VERSION}'s image, ${wanted.reference}`)
    : Effect.void;
  yield* say(`image ${wanted.reference}: ${yield* ensureImage(wanted)}`);

  yield* say("installing the toolbelt bundled with bayma");
  const installed = yield* launch(wanted, "install-toolbelt", [], "stderr");
  yield* installed === 0
    ? Effect.void
    : new ToolbeltFailed({ status: installed });
  yield* say("checking each runtime with bayma doctor");
  const doctor = yield* launch(wanted, "doctor", []);

  const command = yield* install(here);
  yield* say(`installed bayma ${VERSION} at ${command}`);
  const launched: Launched = { command, args: ["mcp-stdio"] };
  let registered = true;
  for (const client of MCP_CLIENTS) {
    const executable = yield* findExecutable(client.executable);
    if (Option.isNone(executable)) {
      yield* say(
        `${client.name}: no ${client.executable} on PATH, so not registered`,
      );
      continue;
    }
    const { status, output } = yield* register(
      client,
      executable.value,
      launched,
    );
    const ran = [client.executable, ...client.add(launched)].join(" ");
    registered &&= status === 0;
    yield* say(
      status === 0
        ? `${client.name}: registered bayma, with ${ran}`
        : `${client.name}: ${ran} failed with status ${status}: ${output.trim()}`,
    );
  }
  yield* say(
    `For any other MCP client:\n${JSON.stringify({ mcpServers: { [SERVER_NAME]: launched } }, null, 2)}`,
  );
  yield* doctor === 0
    ? Effect.void
    : say(
        `warning: bayma doctor failed with status ${doctor}, so a runtime its report above names as failing does not work here; bayma is registered all the same, for the runtimes that do. npx bayma-repl doctor checks them again.`,
      );
  return registered;
});
