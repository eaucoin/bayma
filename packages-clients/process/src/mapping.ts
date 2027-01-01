/** The processes that map files of a directory, as /proc says it, and the end of one. */
import { Effect, FileSystem, Option } from "effect";

/**
 * A process: its pid, its start time (its stat's 22nd field, in clock ticks after boot), which
 * tells it from a process given its pid later, and its command line, its arguments joined by
 * spaces.
 */
export interface MappingProcess {
  readonly pid: number;
  readonly startTime: string;
  readonly cmdline: string;
}

/** A look at every process is many small reads. */
const AT_ONCE = { concurrency: 16 } as const;

/** The start time a process's stat `text` says. */
const startTimeIn = (text: string): Option.Option<string> => {
  // Its name, the second field, is in parentheses and may hold anything: the fields after it begin
  // past the last ")", from the third.
  const field = text
    .slice(text.lastIndexOf(")") + 1)
    .trim()
    .split(" ")[22 - 3];
  return field !== undefined && /^\d+$/u.test(field)
    ? Option.some(field)
    : Option.none();
};

const startTimeAt = (pid: number) =>
  Effect.flatMap(FileSystem.FileSystem, (fs) =>
    Effect.map(
      Effect.option(fs.readFileString(`/proc/${pid}/stat`)),
      Option.flatMap(startTimeIn),
    ),
  );

/** The real user a process's status `text` says it is of. */
const userIn = (text: string): string | undefined =>
  /^Uid:\s+(?<user>\d+)/mu.exec(text)?.groups?.["user"];

/**
 * The processes of this process's user, other than this one, that map a file under one of the
 * directories `roots`, as each one's /proc/<pid>/maps says: none where /proc cannot be read.
 */
export const processesMapping = Effect.fn("processesMapping")(function* (
  roots: ReadonlyArray<string>,
) {
  const fs = yield* FileSystem.FileSystem;
  const unders = roots.map((root) => ` ${root.replace(/\/?$/u, "/")}`);
  const look = Effect.gen(function* () {
    const self = yield* fs.readLink("/proc/self");
    const user = userIn(yield* fs.readFileString("/proc/self/status"));
    const pids = (yield* fs.readDirectory("/proc")).filter(
      (name) => /^\d+$/u.test(name) && name !== self,
    );
    const found = yield* Effect.forEach(
      pids,
      (pid) =>
        Effect.gen(function* () {
          // The start time first: a process given the pid after it has another.
          const startTime = yield* startTimeAt(Number(pid));
          const status = yield* fs.readFileString(`/proc/${pid}/status`);
          const maps = yield* fs.readFileString(`/proc/${pid}/maps`);
          const cmdline = yield* fs.readFileString(`/proc/${pid}/cmdline`);
          return Option.isSome(startTime) &&
            userIn(status) === user &&
            // Each line ends in the mapped file's path, after five fields.
            unders.some((under) => maps.includes(under))
            ? [
                {
                  pid: Number(pid),
                  startTime: startTime.value,
                  cmdline: cmdline.split("\0").filter(Boolean).join(" "),
                },
              ]
            : [];
        }).pipe(
          // Ended as it was looked at, or another user's.
          Effect.orElseSucceed((): ReadonlyArray<MappingProcess> => []),
        ),
      AT_ONCE,
    );
    return found.flat();
  });
  return yield* Effect.orElseSucceed(
    look,
    (): ReadonlyArray<MappingProcess> => [],
  );
});

/**
 * Kills `found` (SIGKILL) if its pid is still its own, of the start time it was found with, read
 * again just before: whether it did.
 */
export const killIfStill = Effect.fn("killIfStill")(function* (
  found: MappingProcess,
) {
  const startTime = yield* startTimeAt(found.pid);
  if (Option.getOrUndefined(startTime) !== found.startTime) {
    return false;
  }
  return yield* Effect.try({
    // eslint-disable-next-line no-restricted-globals -- a process that is no child of this one is signalled by its pid alone
    try: () => process.kill(found.pid, "SIGKILL"),
    catch: () => "gone",
  }).pipe(Effect.orElseSucceed(() => false));
});

/**
 * The hidepid option /proc is mounted with, as the mount table `mounts` (as /proc/mounts reads)
 * says, where it hides any process: with it, a process sees none of other users' but its own.
 */
export const procHidepid = (mounts: string): Option.Option<string> => {
  const options = mounts
    .split("\n")
    .map((line) => line.split(" "))
    .find(([, target, type]) => target === "/proc" && type === "proc")?.[3];
  const hidepid = options
    ?.split(",")
    .find((option) => option.startsWith("hidepid="))
    ?.slice("hidepid=".length);
  return hidepid === undefined || ["0", "off"].includes(hidepid)
    ? Option.none()
    : Option.some(hidepid);
};
