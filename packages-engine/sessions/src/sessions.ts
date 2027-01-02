/** The sessions a server runs, as it is asked about them, and for them. */
import {
  type Exec,
  type ExecActivity,
  type ExecImage,
  type LoggedEvent,
  type RunningExec,
  type SandboxSave,
  type SessionDetail,
  type SessionRole,
  type SessionSummary,
} from "@bayma/model";
import {
  type DiskFailed,
  type GenerationNotMoved,
  Histories,
} from "@bayma/persistence";
import { Context, Effect, type PlatformError } from "effect";

import { makeAdmission } from "./admission.ts";
import { makeContainment } from "./containment.ts";
import { makeDirectories } from "./directories.ts";
import {
  NoImage,
  type Refused,
  type SaveOutlived,
  type ServerStopping,
  type SessionFailed,
  type ShutdownFailed,
  type UnknownExec,
  type UnknownSession,
} from "./errors.ts";
import { makeExecs } from "./execs.ts";
import { makeLedger } from "./ledger.ts";
import { makeLifecycle } from "./lifecycle.ts";
import { makeRemoval } from "./removal.ts";
import { type Creating, makeRequests } from "./requests.ts";
import { makeRoster } from "./roster.ts";
import { makeSaves } from "./saves.ts";
import { type Settings } from "./settings.ts";
import { makeLoad } from "./starting.ts";
import { detailOf, summaryOf } from "./state.ts";
import { makeShutdown } from "./stopping.ts";

/** Why what was asked of a session was not done. */
export type NotDone =
  Refused | ServerStopping | SessionFailed | UnknownExec | UnknownSession;

/** What a save, and a start, need of the state directory. */
export type StateFailed =
  DiskFailed | GenerationNotMoved | PlatformError.PlatformError;

export class Sessions extends Context.Service<
  Sessions,
  {
    /** Takes up what the server before this one kept, once, before anything is asked. */
    readonly load: Effect.Effect<void, StateFailed>;
    readonly list: Effect.Effect<ReadonlyArray<SessionSummary>>;
    readonly detail: (
      sessionId: string,
    ) => Effect.Effect<SessionDetail, UnknownSession>;
    readonly execs: (
      sessionId: string,
    ) => Effect.Effect<ReadonlyArray<Exec>, UnknownSession>;
    readonly exec: (
      sessionId: string,
      execId: string,
    ) => Effect.Effect<Exec, UnknownExec | UnknownSession>;
    /** The image that an exec's message `seq` shows. */
    readonly image: (
      sessionId: string,
      execId: string,
      seq: number,
    ) => Effect.Effect<
      ExecImage & { readonly bytes: Uint8Array },
      NoImage | PlatformError.PlatformError | UnknownExec | UnknownSession
    >;
    /** What was told of a session of late, or of all of them, from the one numbered `seq` on. */
    readonly events: (
      seq: number,
      sessionId?: string,
    ) => Effect.Effect<ReadonlyArray<LoggedEvent>, UnknownSession>;
    /**
     * How many execs are running and queued, and since when none has been. One counts from its
     * submission to its end, whether or not a call still waits on it.
     */
    readonly activity: Effect.Effect<ExecActivity>;
    readonly create: (
      creating: Creating,
    ) => Effect.Effect<SessionSummary, NotDone>;
    /**
     * Has `actorId` control a session, or observe it. One whose controller's client has only just
     * lost its connections is waited for, as long as that may come back.
     */
    readonly attach: (
      sessionId: string,
      actorId: string,
      role: SessionRole,
    ) => Effect.Effect<SessionSummary, NotDone>;
    readonly detach: (
      sessionId: string,
      actorId: string,
    ) => Effect.Effect<SessionSummary, NotDone>;
    readonly resize: (
      sessionId: string,
      actorId: string,
      cols: number,
      rows: number,
    ) => Effect.Effect<SessionSummary, NotDone>;
    /** Has a session run `code` after what it is to run already, brought back first where it is not live. */
    readonly submit: (
      sessionId: string,
      actorId: string,
      code: string,
    ) => Effect.Effect<RunningExec, NotDone>;
    readonly interrupt: (
      sessionId: string,
      actorId: string,
    ) => Effect.Effect<SessionSummary, NotDone>;
    readonly close: (
      sessionId: string,
      actorId: string,
    ) => Effect.Effect<SessionSummary, NotDone>;
    /** An actor's client is gone, from every session. */
    readonly releaseActor: (actorId: string) => Effect.Effect<void>;
    /**
     * Waits until what every session committed, and the files of the directory it works in, is on
     * storage: the sandbox is about to be saved, and where the save cannot be restored, its sessions
     * come back from what storage holds.
     */
    readonly sync: Effect.Effect<void, PlatformError.PlatformError>;
    /**
     * Has the runtime of each session that waits at its prompt collect its garbage, where it can, as a
     * save that ends the sandbox is about to take what it holds: how many did. The others are left.
     */
    readonly collectGarbage: Effect.Effect<number>;
    /**
     * What a save of the sandbox now catches: the generation, which it may be restored at only while
     * it is the one on the disk, and the execs running, which none joins while the server is saved. It
     * is written for a host that reads it after its save, too.
     */
    readonly saving: Effect.Effect<SandboxSave, StateFailed>;
    /** Refuses the sandbox's restore where the state directory has moved on since its save. */
    readonly assertRestorable: Effect.Effect<void, SaveOutlived>;
    /**
     * Tells each live session that it came back whole with the sandbox, saved at `snapshotAtMs`,
     * stopped before as `stopReason` says: through the exec it runs, or runs next.
     */
    readonly restoredWithin: (
      snapshotAtMs: number,
      stopReason?: string,
    ) => Effect.Effect<void, GenerationNotMoved | PlatformError.PlatformError>;
    /** The server holds its stop, for `reason`: those execs it has carry on, and it takes no more. */
    readonly holdStop: (reason: string) => Effect.Effect<void>;
    readonly releaseStop: Effect.Effect<void>;
    /** Stops every session's runtime, those that can be dumped to come back whole. */
    readonly shutdown: Effect.Effect<void, ShutdownFailed>;
  }
>()("@bayma/sessions/Sessions") {}

export const make = Effect.fnUntraced(function* (settings: Settings) {
  const histories = yield* Histories;
  const ledger = yield* makeLedger;
  const directories = yield* makeDirectories;
  const execs = yield* makeExecs(ledger, settings.checkpointReuse);
  const containment = yield* makeContainment(ledger, directories);
  const lifecycle = yield* makeLifecycle(
    ledger,
    execs,
    containment,
    directories,
    settings,
  );
  const roster = yield* makeRoster(containment);
  const removal = yield* makeRemoval(roster, ledger, directories);
  const admission = yield* makeAdmission(roster, ledger, removal, settings);
  const { sessions, sessionOf, execIn } = roster;

  return Sessions.of({
    load: yield* makeLoad(roster, ledger, removal, directories, settings),
    list: Effect.sync(() =>
      [...sessions.values()].map(({ state }) => summaryOf(state)),
    ),
    detail: (sessionId) =>
      Effect.map(sessionOf(sessionId), ({ state }) => detailOf(state)),
    execs: (sessionId) =>
      Effect.map(sessionOf(sessionId), ({ state }) => state.history),
    exec: execIn,
    image: Effect.fnUntraced(function* (sessionId, execId, seq) {
      const { messages } = yield* execIn(sessionId, execId);
      const message = messages.find((each) => each.seq === seq);
      if (message?.kind !== "image") {
        return yield* new NoImage({ execId, seq });
      }
      const bytes = yield* histories.readImage(sessionId, message.messageId);
      return { ...message.image, bytes };
    }),
    events: (seq, sessionId) =>
      sessionId === undefined
        ? Effect.sync(() => ledger.events.since(seq))
        : Effect.map(sessionOf(sessionId), ({ events }) => events.since(seq)),
    ...(yield* makeRequests(
      roster,
      ledger,
      containment,
      lifecycle,
      removal,
      admission,
      settings,
    )),
    ...(yield* makeSaves(roster, ledger, containment, directories)),
    holdStop: roster.holdStop,
    releaseStop: roster.releaseStop,
    shutdown: yield* makeShutdown(
      roster,
      ledger,
      containment,
      removal,
      admission,
      directories,
    ),
  });
});
