import type { ProcessSnapshot, Unrestorable } from "./process-snapshots.ts";

export interface TransportSessionHandle {
  sessionId: string;
  platformId: string;
  pid: number;
  cols: number;
  rows: number;
}

export interface StartSessionInput {
  sessionId: string;
  cwd: string;
  title: string;
  cols: number;
  rows: number;
  /**
   * The session's own scratch directory, which lives as long as the session
   * does, across its runtimes and snapshots: its temporary directory, and
   * where a runtime keeps what it builds.
   */
  scratchDir: string;
}

export type TransportChunkListener = (chunk: Uint8Array) => void;
export type TransportExitListener = (error: Error) => void;

/**
 * Snapshots of a transport's runtime processes: a live session's process
 * tree dumped whole, and restored as a live session again, ready for its next
 * exec, with no startup prompt of its own.
 */
export interface TransportSnapshots {
  /** Dump the session's process tree into `directory`, which ends it. */
  snapshot(
    handle: TransportSessionHandle,
    directory: string,
  ): Promise<ProcessSnapshot>;
  restore(
    input: StartSessionInput,
    snapshot: ProcessSnapshot,
    directory: string,
  ): Promise<TransportSessionHandle>;
  /**
   * Why `snapshot` cannot be restored here, or undefined if it can, given
   * whether it is `ofThisRuntime`, the runtime this bayma has
   * (runtime-digest.ts).
   */
  unrestorable(
    snapshot: ProcessSnapshot,
    ofThisRuntime: boolean,
  ): Unrestorable | undefined;
  /**
   * Why no snapshot can be taken here, as a snapshot of a process started for
   * it finds once, or undefined if one can: asked before a session is dumped.
   */
  unavailableReason(): Promise<string | undefined>;
}

export interface RuntimeTransport {
  startSession(input: StartSessionInput): Promise<TransportSessionHandle>;
  write(
    handle: TransportSessionHandle,
    data: Uint8Array | string,
  ): Promise<void>;
  resize(
    handle: TransportSessionHandle,
    size: { cols: number; rows: number },
  ): Promise<void>;
  subscribe(
    handle: TransportSessionHandle,
    onChunk: TransportChunkListener,
    onExit?: TransportExitListener,
  ): Promise<() => void>;
  waitForInitialPrompt(
    handle: TransportSessionHandle,
    timeoutMs?: number,
  ): Promise<void>;
  interrupt(
    handle: TransportSessionHandle,
    timeoutMs?: number,
  ): Promise<"soft" | "recycle">;
  terminate(handle: TransportSessionHandle): Promise<void>;
  shutdown(): Promise<void>;
  /** Absent where this transport's runtime processes cannot be snapshotted. */
  readonly snapshots?: TransportSnapshots;
  /**
   * Has the runtime of `handle`, idle at its prompt, collect its garbage
   * whole, failing where it has not within `timeoutMs`, which runs on while
   * the server is saved: absent where a collection takes too little off what
   * a save of the sandbox holds of the runtime to be worth its time.
   */
  readonly collectGarbage?: (
    handle: TransportSessionHandle,
    timeoutMs: number,
  ) => Promise<void>;
  /**
   * What the host of `handle`, which ran in the scratch directory
   * `scratchDir` and has ended, left there that a save of the sandbox may map,
   * as a Go host's plugins: the server removes it once the state generation
   * has moved on past every such save.
   */
  endedHostFiles?(scratchDir: string, handle: TransportSessionHandle): string[];
}
