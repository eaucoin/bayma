/**
 * What a session's runtime holds of its own, as the runtime memory budget counts it: the anonymous
 * memory, and the swap, of every process of its process group, as its children are. Pages of files
 * are left out, as the kernel takes them back as it needs. Where the kernel says each process's
 * proportional share, the pages a fork left shared between two count once, not once for each.
 */
import { Context, Effect, FileSystem, Layer, Option } from "effect";

export class HostMemory extends Context.Service<
  HostMemory,
  {
    /** In bytes, where it can be told. */
    readonly heldBy: (pid: number) => Effect.Effect<Option.Option<number>>;
  }
>()("@bayma/sessions/HostMemory") {}

/** The process group that a process's `/proc/<pid>/stat` says it is of. */
const groupIn = (stat: string): Option.Option<number> => {
  // The command's name, in parentheses, may hold anything: the fields after it are the state, the
  // parent's PID, then the process group.
  const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
  return Option.some(Number(fields[2])).pipe(
    Option.filter((group) => Number.isSafeInteger(group) && group > 0),
  );
};

/** The kB `text` says of each of `names`, summed, as smaps has one for each mapping: of all of them, or none. */
const kibIn = (
  text: string,
  names: ReadonlyArray<string>,
): Option.Option<number> =>
  Option.map(
    Option.all(
      names.map((name) => {
        const lines = [
          ...text.matchAll(new RegExp(`^${name}:\\s+(\\d+) kB$`, "gmu")),
        ];
        return lines.length === 0
          ? Option.none()
          : Option.some(lines.reduce((sum, [, kib]) => sum + Number(kib), 0));
      }),
    ),
    (each) => each.reduce((sum, kib) => sum + kib, 0),
  );

/** Where a process's memory is said, the first that says it: in smaps alone, under gVisor. */
const READINGS = [
  ["smaps_rollup", ["Pss_Anon", "SwapPss"]],
  ["smaps_rollup", ["Anonymous", "Swap"]],
  ["status", ["RssAnon", "VmSwap"]],
  ["smaps", ["Anonymous", "Swap"]],
] as const;

export const layer = (proc = "/proc") =>
  Layer.effect(
    HostMemory,
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const read = (pid: number | string, file: string) =>
        Effect.option(fs.readFileString(`${proc}/${pid}/${file}`));
      const groupOf = (pid: number | string) =>
        Effect.map(read(pid, "stat"), Option.flatMap(groupIn));

      const heldByProcess = Effect.fnUntraced(function* (pid: string) {
        for (const [file, names] of READINGS) {
          const kib = Option.flatMap(yield* read(pid, file), (text) =>
            kibIn(text, names),
          );
          if (Option.isSome(kib)) {
            return Option.some(kib.value * 1024);
          }
        }
        return Option.none<number>();
      });

      return HostMemory.of({
        heldBy: Effect.fnUntraced(function* (pid) {
          const group = yield* groupOf(pid);
          if (Option.isNone(group)) {
            return Option.none<number>();
          }
          const entries = yield* Effect.orElseSucceed(
            fs.readDirectory(proc),
            () => [],
          );
          let sum = Option.none<number>();
          for (const entry of entries) {
            if (
              !/^\d+$/u.test(entry) ||
              !Option.contains(yield* groupOf(entry), group.value)
            ) {
              continue;
            }
            const held = yield* heldByProcess(entry);
            if (Option.isSome(held)) {
              sum = Option.some(Option.getOrElse(sum, () => 0) + held.value);
            } else if (Option.isSome(yield* read(entry, "stat"))) {
              // One that has ended counts for nothing; one that runs and cannot be told leaves the
              // group's untold.
              return Option.none<number>();
            }
          }
          return sum;
        }),
      });
    }),
  );
