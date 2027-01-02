import { mkdirSync } from "node:fs";
import {
  type LiveRuntime,
  RuntimeFailed,
  type SessionRuntime,
} from "@bayma/sessions";
import type { ProcessSnapshot, ProcessSnapshotter } from "@bayma/engine";
import { Effect, Option, Queue, Schema, Stream } from "effect";
import { Envelope } from "@bayma/model";

/** What a runtime of this fake says: an envelope of its exec's, or that it is over. */
type Said = Envelope | { kind: "done" };

interface Live {
  printed: Queue.Queue<Uint8Array>;
  /** How many execs it was written, and has yet to end. */
  given: number;
}

const PID = 4_000;

const failed = (reason: string) => new RuntimeFailed({ reason });

const spoken = Schema.decodeUnknownSync(Envelope);

/** Reads what a runtime of this fake prints: a line of JSON for each thing it says. */
function hearing(): (text: string) => { done: boolean; envelopes: Envelope[] } {
  let unended = "";
  return (text) => {
    const lines = (unended + text).split("\n");
    unended = lines.pop()!;
    const said = lines.map((line) => JSON.parse(line) as Said);
    return {
      done: said.some(({ kind }) => kind === "done"),
      envelopes: said
        .filter(({ kind }) => kind !== "done")
        .map((each) => spoken(each)),
    };
  };
}

/** A runtime that runs nothing: each exec given to it says what its test has it say. */
export class FakeRuntime {
  /**
   * Set for every exec to commit this as its checkpoint, as each exec of a
   * checkpointed session must.
   */
  checkpointValue?: unknown;
  /** Whether its processes can be dumped and restored. */
  snapshots = false;
  /** What every exec has as its result, if anything. */
  answer?: string;
  /** Set to have its end fail, once it has ended, with this message. */
  terminationFailure?: string;

  private readonly sessions = new Map<string, Live>();
  private readonly autoComplete: boolean;

  constructor(autoComplete = true) {
    this.autoComplete = autoComplete;
  }

  readonly runtime: SessionRuntime = {
    runtimeId: "bun",
    keepsOfEachCell: Option.none(),
    checkpointCodecs: [
      { codecId: "json-v1", codecVersion: 1, payloadKind: "json-inline" },
    ],
    start: ({ sessionId }) => this.live(sessionId),
    restore: ({ sessionId }) => this.live(sessionId),
    unsnapshottable: Effect.sync(() =>
      this.snapshots ? Option.none() : Option.some({ told: Option.none() }),
    ),
    unrestorable: () => Effect.succeedNone,
    prepare: ({ sessionId }) =>
      Effect.sync(() => ({ input: sessionId, hear: hearing() })),
    probe: { code: "40 + 2", wrong: () => Option.none() },
    leftBehind: () => Effect.succeed([]),
  };

  private live(sessionId: string): Effect.Effect<LiveRuntime> {
    return Effect.gen({ self: this }, function* () {
      const printed = yield* Queue.unbounded<Uint8Array>();
      this.sessions.set(sessionId, { printed, given: 0 });
      return {
        pid: PID,
        output: Stream.fromQueue(printed),
        write: () =>
          Effect.sync(() => {
            this.session(sessionId).given += 1;
            if (this.autoComplete) this.end(sessionId);
          }),
        isGone: Effect.succeed(false),
        interrupt: Effect.succeed("soft" as const),
        terminate: Effect.suspend(() => {
          this.sessions.delete(sessionId);
          return this.terminationFailure === undefined
            ? Effect.void
            : Effect.fail(failed(this.terminationFailure));
        }),
        snapshot: (directory) =>
          Effect.sync((): ProcessSnapshot => {
            mkdirSync(directory, { recursive: true });
            this.sessions.delete(sessionId);
            return {
              pid: PID,
              maxPid: PID + 42,
              stdio: ["pipe:[1]", "pipe:[2]", "pipe:[3]"],
              stdioFds: [0, 1, 2],
              bootId: "fake-boot",
              baymaVersion: "0.0.0-fake",
              createdAtMs: Date.now(),
            };
          }),
        collectGarbage: Option.none(),
      };
    });
  }

  private session(sessionId: string): Live {
    const session = this.sessions.get(sessionId);
    if (!session) throw new Error(`unknown fake session ${sessionId}`);
    return session;
  }

  /** Has the session's exec say `said`. */
  say(sessionId: string, ...said: unknown[]): void {
    Queue.offerUnsafe(
      this.session(sessionId).printed,
      new TextEncoder().encode(
        said.map((each) => `${JSON.stringify(each)}\n`).join(""),
      ),
    );
  }

  /** Ends the session's exec, as one that did what it was to. */
  end(sessionId: string): void {
    const session = this.session(sessionId);
    if (session.given === 0) throw new Error(`${sessionId} runs nothing`);
    session.given -= 1;
    if (this.answer !== undefined)
      this.say(sessionId, { kind: "result", text: this.answer });
    if (this.checkpointValue !== undefined)
      this.say(sessionId, {
        kind: "checkpoint",
        checkpoint: {
          runtimeId: "bun",
          codecId: "json-v1",
          codecVersion: 1,
          payloadKind: "json-inline",
          inlineJson: this.checkpointValue,
          compatibility: {},
        },
      });
    this.say(sessionId, { kind: "done" });
  }

  /** Once the session's runtime was given an exec it has yet to end. */
  async given(sessionId: string): Promise<void> {
    while (this.session(sessionId).given === 0) await Bun.sleep(1);
  }
}

const notAsked = Effect.die(new Error("the snapshotter is not asked this"));

/**
 * The environment's snapshotter, of runtimes that dump and restore
 * themselves: asked only for the PID counter, to keep their PIDs free.
 */
export const COUNTING_SNAPSHOTTER: ProcessSnapshotter = {
  dump: () => notAsked,
  restoring: () => notAsked,
  restoredPid: () => notAsked,
  restoreFailure: () => notAsked,
  counter: Effect.succeedSome({ last: 1_000, max: 4_194_304 }),
  advancePast: () => Effect.void,
  bootId: notAsked,
  unavailable: notAsked,
};
