/** What is kept of a dumped tree, and whether it can be restored here. */
import { Option, Schema } from "effect";

/** Three files, as the kernel names them, such as `socket:[1234]`: a stdin, stdout and stderr. */
export const Stdio = Schema.Tuple([
  Schema.NonEmptyString,
  Schema.NonEmptyString,
  Schema.NonEmptyString,
]);
export type Stdio = typeof Stdio.Type;

const Pid = Schema.Int.check(Schema.isGreaterThan(0));
const Descriptor = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

/** What a restore needs to know about a dumped tree, beyond its images. */
export const ProcessSnapshot = Schema.Struct({
  /** The tree's root, restored at the same PID. */
  pid: Pid,
  /** The highest PID or thread ID in the tree, which a restore needs free. */
  maxPid: Pid,
  /**
   * The stdin, stdout, and stderr the root started with, wherever in the tree they are now: the
   * server's ends of them are outside it, so a restore hands in new ones in their place.
   */
  stdio: Stdio,
  /** Where the root held them when it was dumped: the restored root holds its new stdio there. */
  stdioFds: Schema.Tuple([Descriptor, Descriptor, Descriptor]),
  /** The boot it was taken in: after a reboot, clocks it relies on are gone. */
  bootId: Schema.NonEmptyString,
  /** The bayma that took it, whose payload the tree maps, as another's may have it too. */
  baymaVersion: Schema.NonEmptyString,
  createdAtMs: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)),
}).check(
  Schema.makeFilter(({ pid, maxPid }) =>
    maxPid >= pid
      ? undefined
      : "a process snapshot's highest PID precedes its root's",
  ),
);
export type ProcessSnapshot = typeof ProcessSnapshot.Type;

/** Why a snapshot cannot be restored here. */
export interface Unrestorable {
  /** Worded to follow "as". */
  readonly reason: string;
  /** Whether the bayma that took it could restore it still. */
  readonly elsewhere: boolean;
}

/** Where a snapshot would be restored. */
export interface Here {
  readonly bootId: string;
  readonly baymaVersion: string;
  /** Whether the runtime the snapshot is of is the one this bayma has. */
  readonly sameRuntime: boolean;
}

/** Why `snapshot` cannot be restored here, if it cannot. */
export const unrestorable = (
  snapshot: Pick<ProcessSnapshot, "bootId" | "baymaVersion">,
  { bootId, baymaVersion, sameRuntime }: Here,
): Option.Option<Unrestorable> => {
  if (snapshot.bootId !== bootId) {
    return Option.some({
      reason: "the machine has restarted since it was taken",
      elsewhere: false,
    });
  }
  return snapshot.baymaVersion === baymaVersion || sameRuntime
    ? Option.none()
    : Option.some({
        reason: `it was taken by bayma ${snapshot.baymaVersion}, whose runtime is not the one this bayma, ${baymaVersion}, has`,
        elsewhere: true,
      });
};
