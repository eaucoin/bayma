/**
 * Whether the kernel killed a process for its memory, as the cgroup the server runs in (v2) counts
 * its kills (memory.events, oom_kill), and the limit it ran out of (memory.max): what tells a
 * runtime killed so from one killed otherwise, as a kernel that kills the largest process of a
 * cgroup out of its memory alone, as a Kubernetes node told singleProcessOOMKill does, kills a
 * runtime and leaves the server running. Its kills are counted as a runtime starts and again as it
 * dies of SIGKILL, one the server did not send it itself, so no kill before it started is taken for
 * its own; of one CRIU restored, which CRIU runs and exits 0 as the kernel kills it, as it dies at
 * all. The count is the whole cgroup's, every runtime's and every process's a cell starts, so it
 * cannot tell a runtime the kernel killed from one something else killed with SIGKILL after another
 * process of the cgroup ran out of its memory, nor a restored runtime that exits of itself, as a
 * cell's sys.exit ends it, just after one: rare, and taken for the runtime's own. Where the
 * cgroup's files cannot be read, as under cgroup v1, nothing is said of memory.
 *
 * Which process the kernel kills: the one of the cgroup holding the most memory, weighed by its
 * oom_score_adj, from -1000, never, to 1000, first. The server has every process it starts that
 * holds memory for others, a session's runtime, CRIU restoring one, the toolbelt's install, raise
 * its own to 1000 (killedFirst), so that the kernel kills any of them before the server, however
 * little they hold. Raising it needs no privilege; lowering it below what the container started
 * with does (CAP_SYS_RESOURCE), so the server leaves its own as it found it. That leaves one
 * window: Linux 7.0's memory cgroup OOM killer no longer sees a process it killed once that process
 * is exiting (a72f73c4dd9b, which hides exiting processes from what walks a cgroup's), so for the
 * tens of milliseconds the kernel takes to free a killed runtime's memory, any process of the
 * cgroup that asks for more is answered by another kill, of the next it sees, which is the server
 * where nothing it started runs. Only a server the kernel never kills closes it: a launcher
 * privileged to do so starts the server at -1000 (docker run --oom-score-adj -1000), and what the
 * server starts raises its own from there.
 */
import {
  Clock,
  Context,
  Effect,
  FileSystem,
  Layer,
  Option,
  Path,
} from "effect";

/** The oom_score_adj of a process the kernel kills first for memory. */
export const KILLED_FIRST = 1000;

/**
 * What a shell runs to raise its own adjustment to KILLED_FIRST, which the process it then execs
 * keeps. The process raises its own, as only it may once it runs a binary with file capabilities,
 * as CRIU's, whose /proc files are root's from then on; where the kernel refuses, it runs on as it
 * was.
 */
export const KILL_FIRST = `{ echo ${KILLED_FIRST} > /proc/self/oom_score_adj; } 2>/dev/null`;

/** A program, and what it is run with. */
export interface Program {
  readonly file: string;
  readonly args: ReadonlyArray<string>;
}

/**
 * `program`, run by a shell that has the kernel kill it before the server as the cgroup runs out of
 * memory, and what it starts, which inherits its adjustment.
 */
export const killedFirst = ({ file, args }: Program): Program => ({
  file: "/bin/sh",
  args: ["-c", `${KILL_FIRST}; exec "$0" "$@"`, file, ...args],
});

/** A kill for memory: the limit the cgroup ran out of, where it has one. */
export interface MemoryKill {
  readonly limit: Option.Option<string>;
}

/** `bytes` as Kubernetes would write it: in whole GiB or MiB where it is. */
export const asQuantity = (bytes: number): string => {
  if (bytes % 2 ** 30 === 0) {
    return `${bytes / 2 ** 30}Gi`;
  }
  return bytes % 2 ** 20 === 0 ? `${bytes / 2 ** 20}Mi` : String(bytes);
};

/** What a runtime killed for its memory did, as a sentence's end. */
export const ranOutOf = ({ limit }: MemoryKill): string =>
  Option.match(limit, {
    onNone: () => "ran out of memory",
    onSome: (quantity) => `ran out of its memory (${quantity})`,
  });

/** Where a process's cgroup is, as it sees it in a container of its own. */
export const CGROUP_DIRECTORY = "/sys/fs/cgroup";

// How often what the cgroup holds is read as the kernel frees what a process it killed held, for
// how long it must not fall to be freed, and for how long at most it is read.
const POLL = "20 millis";
const FREED_AFTER_MILLIS = 100;
const FREEING_TIMEOUT = "2 seconds";

/** The cgroup the server runs in. */
export class Cgroup extends Context.Service<
  Cgroup,
  {
    /**
     * Counts the kills for memory now, as a process starts: what tells, as it dies, whether one
     * since was its own.
     */
    readonly watchKills: Effect.Effect<
      Effect.Effect<Option.Option<MemoryKill>>
    >;
    /**
     * Waits for the kernel to have freed what a process it killed for memory held, as the anonymous
     * memory the cgroup holds has stopped falling, or for long enough, or not at all where it
     * cannot be read. The process may end before its memory is freed, as where the kernel's reclaim
     * held it as the process died, and the kernel answers whatever asks the cgroup for memory
     * meanwhile with another kill, of the next process it sees: a runtime started again at once
     * would be that one.
     */
    readonly freed: Effect.Effect<void>;
  }
>()("@bayma/process/Cgroup") {}

/** The number `name` is given in `table`, a line for each name. */
const countIn = (table: string, name: string): Option.Option<number> => {
  const line = table.split("\n").find((each) => each.startsWith(`${name} `));
  const count = Number(line?.slice(name.length));
  return line === undefined || !Number.isSafeInteger(count)
    ? Option.none()
    : Option.some(count);
};

/** The cgroup at `directory`. */
export const layer = (
  directory: string = CGROUP_DIRECTORY,
): Layer.Layer<Cgroup, never, FileSystem.FileSystem | Path.Path> =>
  Layer.effect(
    Cgroup,
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const read = (name: string) =>
        Effect.option(fs.readFileString(path.join(directory, name)));
      const count = (file: string, name: string) =>
        Effect.map(
          read(file),
          Option.flatMap((table) => countIn(table, name)),
        );

      const kills = count("memory.events", "oom_kill");
      const limit = Effect.map(
        read("memory.max"),
        Option.flatMap((text) =>
          /^\d+$/u.test(text.trim())
            ? Option.some(asQuantity(Number(text)))
            : Option.none(),
        ),
      );
      const anonymous = count("memory.stat", "anon");

      const settled = (lowest: number, fellAt: number): Effect.Effect<void> =>
        Effect.gen(function* () {
          yield* Effect.sleep(POLL);
          const held = yield* anonymous;
          const now = yield* Clock.currentTimeMillis;
          if (Option.isSome(held) && held.value < lowest) {
            return yield* settled(held.value, now);
          }
          return yield* Option.isNone(held) ||
          now - fellAt >= FREED_AFTER_MILLIS
            ? Effect.void
            : settled(lowest, fellAt);
        });

      return Cgroup.of({
        watchKills: Effect.map(kills, (before) =>
          Effect.gen(function* () {
            const now = yield* kills;
            return Option.isSome(before) &&
              Option.isSome(now) &&
              now.value > before.value
              ? Option.some({ limit: yield* limit })
              : Option.none();
          }),
        ),
        freed: Effect.gen(function* () {
          const held = yield* anonymous;
          if (Option.isSome(held)) {
            yield* settled(held.value, yield* Clock.currentTimeMillis);
          }
        }).pipe(Effect.timeoutOption(FREEING_TIMEOUT), Effect.asVoid),
      });
    }),
  );
