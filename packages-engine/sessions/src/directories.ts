/**
 * The directories sessions have in the state directory besides what is kept of them: their scratch,
 * which their runtimes write as they like, and their process snapshots. Removing one is a cleanup: what
 * it could not do is told to the operator, and stops nothing.
 */
import { Operator } from "@bayma/core/operator";
import { Histories, removeTree, StateDirectory } from "@bayma/persistence";
import { killIfStill, processesMapping, procHidepid } from "@bayma/process";
import {
  Clock,
  Duration,
  Effect,
  FileSystem,
  Option,
  Path,
  Schedule,
} from "effect";

// How long a fresh start waits for the runtimes of the server before it, which it kills, to stop
// mapping their files, and how often it looks.
const ENDED_WAIT = Duration.seconds(10);
const ENDED_POLL = "50 millis";

export const makeDirectories = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { directory } = yield* StateDirectory;
  const histories = yield* Histories;
  const { tell } = yield* Operator;
  const services = yield* Effect.context<FileSystem.FileSystem | Path.Path>();

  const scratches = path.join(directory, "scratch");
  const snapshots = path.join(directory, "snapshots");
  const scratchOf = (sessionId: string) => path.join(scratches, sessionId);
  const snapshotOf = (sessionId: string) => path.join(snapshots, sessionId);

  /** Removes `target`, or tells the operator that `what` stays. */
  const remove = (target: string, what: string) =>
    removeTree(target).pipe(
      Effect.catch(({ message }) =>
        tell(`bayma: could not remove ${target}, ${what}: ${message}`),
      ),
      Effect.provideContext(services),
    );

  const namesIn = (parent: string) =>
    Effect.orElseSucceed(fs.readDirectory(parent), () => []);

  /** Removes the directories no session `owns` any more, and the process snapshots of none. */
  const sweep = Effect.fnUntraced(function* (
    owns: (sessionId: string) => boolean,
    hasSnapshot: (sessionId: string) => boolean,
  ) {
    for (const [parent, isOwned] of [
      [scratches, owns],
      [snapshots, hasSnapshot],
      [histories.images, owns],
    ] as const) {
      for (const sessionId of yield* namesIn(parent)) {
        yield* isOwned(sessionId)
          ? Effect.void
          : remove(
              path.join(parent, sessionId),
              `the directory of session ${sessionId}, which no session owns`,
            );
      }
    }
  });

  /** Kills what still maps a file of any session's scratch, and says so, until nothing does. */
  const endMapping = Effect.fnUntraced(function* () {
    const mounts = yield* Effect.orElseSucceed(
      fs.readFileString("/proc/mounts"),
      () => "",
    );
    yield* Option.match(procHidepid(mounts), {
      onNone: () => Effect.void,
      onSome: (hidepid) =>
        tell(
          `bayma: /proc is mounted with hidepid=${hidepid}, so the hosts of the server before this one are seen only where they are of its user`,
        ),
    });
    const root = yield* fs.realPath(scratches);
    const until =
      (yield* Clock.currentTimeMillis) + Duration.toMillis(ENDED_WAIT);
    /** Kills what it finds, until nothing is found or it has looked for long enough: whether it is done. */
    const look = Effect.gen(function* () {
      const mapping = yield* processesMapping([root]);
      if (mapping.length === 0) {
        return true;
      }
      if ((yield* Clock.currentTimeMillis) > until) {
        yield* tell(
          `bayma: processes ${mapping.map(({ pid }) => pid).join(", ")} still map files of sessions' scratch directories after ${Duration.toMillis(ENDED_WAIT)} ms, which are removed beneath them`,
        );
        return true;
      }
      for (const found of mapping) {
        yield* (yield* killIfStill(found))
          ? tell(
              `bayma: killed process ${found.pid} (${found.cmdline}), a host of the server before this one, which still mapped files of a session's scratch directory`,
            )
          : Effect.void;
      }
      return false;
    });
    yield* look.pipe(
      Effect.repeat({
        schedule: Schedule.spaced(ENDED_POLL),
        until: (done) => done,
      }),
      Effect.provideContext(services),
    );
  });

  /**
   * Empties the scratch of sessions `without` a process snapshot of what the runtimes of the servers
   * before this one left there, as this one starts and runs none yet: a snapshot's processes map what
   * they left, and their restore needs it. Their server ended, so they end too; one of this server's
   * user that maps a file there meanwhile is killed first, so that none goes on mapping what is
   * removed, which a save would then hold whole.
   */
  const emptyScratch = Effect.fnUntraced(function* (
    without: (sessionId: string) => boolean,
  ) {
    const sessionIds = yield* namesIn(scratches);
    yield* sessionIds.length === 0 ? Effect.void : endMapping();
    for (const sessionId of sessionIds.filter((each) => without(each))) {
      const scratch = scratchOf(sessionId);
      const names = yield* Effect.catch(
        fs.readDirectory(scratch),
        ({ message }) =>
          Effect.as(
            tell(
              `bayma: could not read ${scratch}, the scratch directory of session ${sessionId}: ${message}`,
            ),
            [],
          ),
      );
      for (const name of names) {
        yield* remove(
          path.join(scratch, name),
          `which a host of the server before left in session ${sessionId}'s scratch directory`,
        );
      }
    }
  });

  return {
    /** What is kept, and the directories sessions work in, are on the disk once it is synced. */
    root: directory,
    scratchOf,
    snapshotOf,
    /** Makes a session's scratch, its own to read and write. */
    makeScratch: (sessionId: string) =>
      fs.makeDirectory(scratchOf(sessionId), { recursive: true, mode: 0o700 }),
    remove,
    sweep,
    emptyScratch: (without: (sessionId: string) => boolean) =>
      Effect.catch(emptyScratch(without), ({ message }) =>
        tell(
          `bayma: could not empty the scratch directories of the sessions the server before left: ${message}`,
        ),
      ),
    /**
     * Removes `left`, what an ended runtime of `sessionId` left in its scratch: what a process maps
     * still, as one that is exiting, stays, for the session's close or a fresh start.
     */
    removeLeft: (sessionId: string, left: ReadonlyArray<string>) =>
      Effect.forEach(
        left,
        (target) =>
          Effect.gen(function* () {
            const mapping = yield* processesMapping([
              yield* fs.realPath(target),
            ]);
            yield* mapping.length > 0 ? Effect.void : removeTree(target);
          }).pipe(
            Effect.catch(({ message }) =>
              tell(
                `bayma: could not remove ${target}, which an ended host of session ${sessionId} left: ${message}`,
              ),
            ),
            Effect.provideContext(services),
          ),
        { discard: true },
      ),
  };
});

export type Directories = Effect.Success<typeof makeDirectories>;
