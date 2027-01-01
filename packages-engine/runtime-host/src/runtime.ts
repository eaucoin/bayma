/** How a language's runtime is run, as the language says it, and what it is asked while it runs. */
import { type Program } from "@bayma/process";
import { type Duration, type Effect } from "effect";

/** What a session's runtime is started with. */
export interface Starting {
  readonly sessionId: string;
  readonly cwd: string;
  /**
   * The session's own scratch directory, which lives as long as the session does, across its runtimes
   * and snapshots: its temporary directory, and where a runtime keeps what it builds.
   */
  readonly scratchDir: string;
}

/**
 * A line written to a runtime at its prompt, made of a fresh nonce, and what the runtime prints once
 * it has run it, which the line itself does not hold, so that an echo of the line is not taken for it.
 */
export interface Probe {
  readonly input: string;
  readonly expectedOutput: string;
}

/** A language's runtime. */
export interface RuntimeProfile<E = never> {
  /** What it is run as, and the variables it is given besides the server's own. */
  readonly command: (starting: Starting) => Program & {
    readonly env?: Readonly<Record<string, string | undefined>>;
  };
  /** What is to be done before it is started, as by one that must build something. */
  readonly prepare?: Effect.Effect<void, E>;
  /** What its prompt is matched by: a global expression. */
  readonly prompt: RegExp;
  /** How long it may take from its start to its first prompt, where that is longer than most need. */
  readonly startup?: Duration.Input;
  /** How it is interrupted: by a signal, by what a terminal would send it, or only by its end. */
  readonly interrupt: "recycle" | "sigint" | "write_ctrl_c";
  /** What tells that it runs cells again once it has been interrupted. */
  readonly interruptProbe?: (nonce: string) => Probe;
  /**
   * The line that has it collect its garbage whole, where a collection takes much off what a save of
   * the sandbox holds of it.
   */
  readonly garbageProbe?: (nonce: string) => Probe;
  /** How long the end of a line is held back from the rest of it. */
  readonly lineSubmitDelay?: Duration.Input;
  /** Whether CRIU can dump it. */
  readonly snapshots: boolean;
}
