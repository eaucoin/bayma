/**
 * A PID namespace's counter, which hands out PIDs in turn, and what a server does with it so that
 * the PIDs its snapshots' trees had stay free for their restore.
 */
import { Option } from "effect";

import { type ProcessSnapshot } from "./snapshot.ts";

/** A PID namespace's PID counter. */
export interface PidCounter {
  /** The last PID it handed out. */
  readonly last: number;
  /** The pid_max its PIDs end below, past which it wraps to its lowest free ones. */
  readonly max: number;
}

/**
 * How many PIDs a server's start moves its PID counter through at most for the process snapshots it
 * holds: some 8 s where it climbs them a process a PID, at the 12,000 a second a machine forks,
 * well within the time a server is given to start.
 */
export const PID_ADVANCE_BUDGET = 100_000;

/**
 * The PID every session's runtime starts above where its processes can be snapshotted, so that each
 * snapshot's tree, restored at the PIDs it had, lies above everything the restoring server starts
 * before it reserves them: its own threads, which no reservation can come before, and what its
 * container ran before it, a few dozen PIDs in a fresh one. Far above those, and far below the
 * 32768 a kernel's PID limit is at its lowest by default (gVisor's is 65536), it leaves the counter
 * more than 20,000 PIDs to climb before it wraps. Where the limit is below it, it cannot be
 * reached, and that is reported.
 */
export const SESSION_PID_FLOOR = 10_000;

/**
 * The lowest PID a namespace's counter hands out once it has wrapped, as Linux's RESERVED_PIDS keeps
 * those below it for the processes a system starts first.
 */
const LOWEST_WRAPPED_PID = 300;

/** Whether `counter` is past `pid`, with a PID left before it wraps. */
export const isPast = ({ last, max }: PidCounter, pid: number): boolean =>
  last >= pid && last < max - 1;

/**
 * How many PIDs `counter` hands out before it hands out `pid`: those up to its pid_max first, and
 * then, once it has wrapped, those from LOWEST_WRAPPED_PID up; Infinity for a PID it never hands out
 * again, at or past its pid_max, or below LOWEST_WRAPPED_PID and behind it.
 */
export const pidsBefore = ({ last, max }: PidCounter, pid: number): number => {
  if (pid >= max) {
    return Infinity;
  }
  if (pid > last) {
    return pid - last - 1;
  }
  return pid < LOWEST_WRAPPED_PID
    ? Infinity
    : max - last - 1 + (pid - LOWEST_WRAPPED_PID);
};

/** What a server's start does with its PID counter for the snapshots it holds. */
export interface PidReservation {
  /** The PID it moves the counter past, and whether round its wrap; none where no snapshot needs it. */
  readonly advance: Option.Option<{
    readonly past: number;
    readonly wrapping: boolean;
  }>;
  /**
   * The snapshots it moves the counter past none of the PIDs of, as they lie further ahead of it
   * than the budget: how many, and how far the nearest's last PID is, in PIDs the counter hands out
   * before it.
   */
  readonly beyond: Option.Option<{
    readonly count: number;
    readonly nearest: number;
  }>;
}

/**
 * What a server's start does with `counter` for the stored process snapshots `snapshots`, which
 * restore their trees at the PIDs they had, as a restore places each with clone3's set_tid: of those
 * the counter would hand out PIDs of within `budget` PIDs, it is moved past the last's highest, round
 * its wrap where that lies behind it, so nothing started from now on takes a PID one of them needs;
 * the others are left, each to restore while its PIDs stay free, as they do until the counter has
 * climbed that far, and else, as a restore that finds a PID taken does, from its checkpoint.
 */
export const pidReservation = (
  counter: PidCounter,
  snapshots: ReadonlyArray<Pick<ProcessSnapshot, "maxPid">>,
  budget: number = PID_ADVANCE_BUDGET,
): PidReservation => {
  // The PIDs handed out before the counter is past each snapshot's highest.
  const needs = snapshots
    .map(({ maxPid }) => ({
      past: maxPid,
      need: pidsBefore(counter, maxPid) + 1,
    }))
    .toSorted((one, other) => one.need - other.need);
  const near = needs.filter(({ need }) => need <= budget);
  const [nearest] = needs.slice(near.length);
  return {
    advance: Option.map(Option.fromUndefinedOr(near.at(-1)), ({ past }) => ({
      past,
      wrapping: past <= counter.last,
    })),
    beyond: Option.map(Option.fromUndefinedOr(nearest), ({ need }) => ({
      count: needs.length - near.length,
      nearest: need,
    })),
  };
};
