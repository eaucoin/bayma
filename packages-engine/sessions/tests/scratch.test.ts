/** What becomes of the files that runtimes leave in their sessions' scratch. */
import { expect, live, slow } from "@bayma/testing";
import { Effect, FileSystem, Option } from "effect";
import { ChildProcess } from "effect/process";

import {
  ACTOR,
  makeLanguage,
  makeWorld,
  opened,
  ran,
  said,
  serve,
  type World,
} from "@bayma/sessions/testing";

const scratchOf = ({ directory }: World, sessionId: string) =>
  `${directory}/scratch/${sessionId}`;

/** Has a server leave a session that comes back from its checkpoint, and its scratch. */
const leftBy = Effect.fnUntraced(function* (world: World) {
  world.language.unsnapshottable = Option.some({ told: Option.none() });
  const server = yield* serve(world);
  const sessionId = yield* opened(server, { durabilityMode: "checkpointed" });
  yield* server.shutdown;
  yield* server.killed;
  return sessionId;
});

/** Makes `directory` what none but root may change, for as long as the test lasts. */
const locked = Effect.fnUntraced(function* (directory: string) {
  const fs = yield* FileSystem.FileSystem;
  yield* Effect.acquireRelease(fs.chmod(directory, 0o555), () =>
    Effect.orDie(fs.chmod(directory, 0o755)),
  );
});

slow(
  "a server that starts removes what the runtimes before it left, read-only as Go's module cache is, and ends what still maps it",
  "processes are started",
  Effect.gen(function* () {
    const world = yield* makeWorld();
    const fs = yield* FileSystem.FileSystem;
    const sessionId = yield* leftBy(world);
    const scratch = scratchOf(world, sessionId);
    const modules = `${scratch}/go/pkg/mod`;
    yield* fs.makeDirectory(modules, { recursive: true });
    yield* fs.writeFileString(`${modules}/module.go`, "");
    yield* fs.chmod(modules, 0o555);
    yield* fs.copyFile("/bin/sleep", `${scratch}/host`);
    yield* fs.chmod(`${scratch}/host`, 0o755);
    yield* fs.copyFile(`${scratch}/host`, `${world.directory}/other`);
    yield* fs.chmod(`${world.directory}/other`, 0o755);
    const host = yield* ChildProcess.make(`${scratch}/host`, ["60"]);
    const other = yield* ChildProcess.make(`${world.directory}/other`, ["60"]);
    yield* serve(world);
    expect(yield* fs.readDirectory(scratch)).toEqual([]);
    expect(yield* host.isRunning).toBe(false);
    expect(yield* other.isRunning).toBe(true);
    expect(world.said).toEqual([
      `bayma: killed process ${host.pid} (${scratch}/host 60), a host of the server before this one, which still mapped files of a session's scratch directory`,
    ]);
  }),
);

live(
  "what a server that starts cannot remove of a session's scratch it says, and it starts",
  Effect.gen(function* () {
    const world = yield* makeWorld();
    const fs = yield* FileSystem.FileSystem;
    const sessionId = yield* leftBy(world);
    const scratch = scratchOf(world, sessionId);
    yield* fs.writeFileString(`${scratch}/left`, "");
    yield* locked(scratch);
    const server = yield* serve(world);
    expect(yield* server.list).toMatchObject([{ sessionId }]);
    expect(said(world).join("\n")).toContain("could not remove");
    expect(world.said[0]).toContain(`${scratch}/left`);
  }),
);

live(
  "a scratch that is no directory is said, and stops nothing",
  Effect.gen(function* () {
    const world = yield* makeWorld();
    const fs = yield* FileSystem.FileSystem;
    const sessionId = yield* leftBy(world);
    const scratch = scratchOf(world, sessionId);
    yield* fs.remove(scratch, { recursive: true });
    yield* fs.writeFileString(scratch, "");
    const server = yield* serve(world);
    expect(yield* server.list).toMatchObject([{ sessionId }]);
    expect(said(world)[0]).toContain("could not read");
  }),
);

live(
  "a session whose scratch cannot be removed is closed all the same, what stays said",
  Effect.gen(function* () {
    const world = yield* makeWorld();
    const server = yield* serve(world);
    const sessionId = yield* opened(server);
    yield* locked(`${world.directory}/scratch`);
    expect((yield* server.close(sessionId, ACTOR)).status).toBe("closed");
    expect(yield* server.list).toEqual([]);
    expect(world.said).toHaveLength(1);
    expect(world.said[0]).toContain(
      `could not remove ${scratchOf(world, sessionId)}`,
    );
  }),
);

live(
  "what a runtime left behind goes once the one started in its place is, and not before",
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const language = yield* makeLanguage("go", {
      leftBehind: (scratch, pid) => Effect.succeed([`${scratch}/${pid}`]),
    });
    const world = yield* makeWorld(language);
    const server = yield* serve(world);
    const sessionId = yield* opened(server, { runtimeId: "go" });
    const left = `${scratchOf(world, sessionId)}/${language.last(sessionId).pid}`;
    yield* fs.writeFileString(left, "");
    language.starting = Effect.orDie(
      Effect.map(fs.exists(left), (there) => {
        expect(there).toBe(true);
      }),
    );
    yield* language.dies(sessionId);
    yield* language.startedTimes(2);
    yield* ran(server, world, sessionId);
    expect(yield* fs.exists(left)).toBe(false);
  }),
);
