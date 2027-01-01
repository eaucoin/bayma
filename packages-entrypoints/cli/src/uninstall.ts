/**
 * Taking bayma off this machine: its registrations, the commands installed for MCP clients, the
 * images of bayma this command pulled, the toolbelt, and bayma's cache; to purge it, REPL sessions'
 * state too.
 */
import { Docker } from "@bayma/docker";
import { Effect, FileSystem, Option, Schema } from "effect";

import { findExecutable, MCP_CLIENTS, runClient } from "./clients.ts";
import { connect } from "./connect.ts";
import { override } from "./image.ts";
import { places } from "./paths.ts";
import { IMAGE_REPOSITORY } from "./release.ts";
import { say } from "./say.ts";

/**
 * bayma runs now. What is removed is what it would go on using, and it would write its REPL
 * sessions' state back as it shut down.
 */
export class StillRunning extends Schema.TaggedError<StillRunning>()(
  "StillRunning",
  { containers: Schema.Int },
) {
  override get message(): string {
    return `bayma runs in ${this.containers} container${this.containers === 1 ? "" : "s"} now, serving MCP clients: close them, then uninstall`;
  }
}

/** The references of bayma's images that its commands pulled: by digest, from its repository. */
const pulledImages = Effect.flatMap(Docker, ({ images }) =>
  Effect.map(images, (all) =>
    all.flatMap(({ RepoDigests }) =>
      (RepoDigests ?? []).filter((reference) =>
        reference.startsWith(`${IMAGE_REPOSITORY}@`),
      ),
    ),
  ),
);

/** How many containers of `references` run now. */
const runningOf = Effect.fnUntraced(function* (
  references: ReadonlyArray<string>,
) {
  const docker = yield* Docker;
  const each = yield* Effect.forEach(references, docker.containersOf);
  return each.flat().filter(({ State }) => State === "running").length;
});

/** Removes `path`, where there is anything, and says it was `what`. */
const remove = Effect.fnUntraced(function* (path: string, what: string) {
  const fs = yield* FileSystem.FileSystem;
  if (yield* fs.exists(path)) {
    yield* fs.remove(path, { recursive: true, force: true });
    yield* say(`removed ${what}, ${path}`);
  }
});

export const uninstall = Effect.fn("uninstall")(function* (purge: boolean) {
  const fs = yield* FileSystem.FileSystem;
  const here = yield* places;
  const named = Option.toArray(yield* override);
  const pulled = yield* connect(pulledImages).pipe(
    Effect.map(Option.some),
    Effect.catch(({ message }) =>
      Effect.as(
        say(`${message}; bayma's images are left as they are`),
        Option.none<ReadonlyArray<string>>(),
      ),
    ),
  );
  if (Option.isSome(pulled)) {
    const containers = yield* connect(runningOf([...pulled.value, ...named]));
    yield* containers > 0 ? new StillRunning({ containers }) : Effect.void;
  }

  for (const client of MCP_CLIENTS) {
    const executable = yield* findExecutable(client.executable);
    if (Option.isSome(executable)) {
      const { status, output } = yield* runClient(
        executable.value,
        client.remove,
      );
      yield* say(
        status === 0
          ? `${client.name}: removed bayma`
          : `${client.name}: removed nothing: ${output.trim()}`,
      );
    }
  }

  for (const reference of Option.getOrElse(pulled, () => [])) {
    yield* connect(
      Effect.flatMap(Docker, (docker) => docker.removeImage(reference)),
    );
    yield* say(`removed the image ${reference}`);
  }
  // All of bayma's data directory is bayma's: beside the toolbelt and this command's installs are
  // the lock installs take and what a stopped one left, so it goes whole.
  yield* remove(
    here.data,
    "the toolbelt bundled with bayma and bayma's commands for MCP clients",
  );
  yield* remove(here.cache, "bayma's cache");

  if (!(yield* fs.exists(here.state))) {
    return;
  }
  if (!purge) {
    yield* say(
      `kept REPL sessions' state, in ${here.state}; uninstall --purge removes it`,
    );
    return;
  }
  const { length } = yield* fs.readDirectory(here.state);
  yield* say(
    `removing REPL sessions' state, of the ${length} director${length === 1 ? "y" : "ies"} MCP clients launched bayma from: every REPL session's catalog entry, execution history, checkpoints, and process snapshots`,
  );
  yield* remove(here.state, "REPL sessions' state");
});
