/**
 * A session as it is, and what each thing that happens to it makes of it and tells its clients: all
 * that is decided of sessions, and nothing of how it comes about.
 */
import { type ProcessSnapshot } from "@bayma/criu";
import {
  type Checkpoint,
  type DurabilityMode,
  ended,
  type Exec,
  type ExecHistory,
  type ExecNotice,
  finishedEvent,
  interrupted,
  type InterruptionReason,
  isPending,
  messageEvent,
  noticeAfter,
  type RuntimeId,
  saying,
  type SessionDetail,
  type SessionEvent,
  type SessionRole,
  type SessionStatus,
  type SessionSummary,
  started,
} from "@bayma/model";
import { type CatalogEntry, type UnreadableEntry } from "@bayma/persistence";
import { Option } from "effect";

/** Which checkpoint a session last committed. */
export interface Committed {
  readonly revision: string;
  readonly updatedAtMs: number;
}

export interface SessionState {
  readonly sessionId: string;
  /** None of one whose catalog entry cannot be read. */
  readonly runtimeId: Option.Option<RuntimeId>;
  readonly title: string;
  readonly cwd: string;
  readonly status: SessionStatus;
  readonly quarantineReason: Option.Option<string>;
  readonly durabilityMode: DurabilityMode;
  readonly createdAtMs: number;
  readonly updatedAtMs: number;
  readonly cols: number;
  readonly rows: number;
  /** How many runtimes it has had. */
  readonly runtimeGeneration: number;
  readonly checkpoint: Option.Option<Committed>;
  /** Its process tree, dumped when a server stopped, to restore. */
  readonly snapshot: Option.Option<ProcessSnapshot>;
  /** Why that cannot be restored here. */
  readonly unrestorable: Option.Option<string>;
  readonly controller: Option.Option<string>;
  readonly observers: ReadonlyArray<string>;
  /** Every exec it was asked to run. It runs one at a time, in this order: those to come are its last. */
  readonly history: ExecHistory;
  /** How it came back, for the next exec it runs to be told. */
  readonly notice: Option.Option<ExecNotice>;
  /** Whether what it is can be kept: not where what was kept of it cannot be read. */
  readonly kept: boolean;
  /** The catalog's file of it, where that is what cannot be read. */
  readonly unreadable: Option.Option<UnreadableEntry>;
}

/** What something that happened makes of a session, and what its clients are told of it, in order. */
export interface Change {
  readonly state: SessionState;
  readonly events: ReadonlyArray<SessionEvent>;
}

export const unchanged = (state: SessionState): Change => ({
  state,
  events: [],
});

/** `change`, and then `next`. */
export const andThen = (
  { state, events }: Change,
  next: (state: SessionState) => Change,
): Change => {
  const after = next(state);
  return { state: after.state, events: [...events, ...after.events] };
};

const touched = (state: SessionState, atMs: number): SessionState => ({
  ...state,
  updatedAtMs: Math.max(
    atMs,
    state.updatedAtMs,
    Option.match(state.checkpoint, {
      onNone: () => 0,
      onSome: ({ updatedAtMs }) => updatedAtMs,
    }),
  ),
});

/** Those a session's clients are told through: who controls it, and who observes it. */
export const actorsOf = ({
  controller,
  observers,
}: SessionState): ReadonlyArray<string> => [
  ...new Set([...Option.toArray(controller), ...observers]),
];

/** `state`, its status `status`, and `reason` why where there is one to tell. */
const become = (
  state: SessionState,
  status: SessionStatus,
  reason?: string,
): Change => ({
  state: { ...state, status },
  events: [
    {
      type: "session/statusChanged",
      sessionId: state.sessionId,
      status,
      reason,
    },
  ],
});

/** What a session is asked for as. */
export interface Asked {
  readonly sessionId: string;
  readonly runtimeId: RuntimeId;
  readonly title: string;
  readonly cwd: string;
  readonly durabilityMode: DurabilityMode;
  readonly cols: number;
  readonly rows: number;
}

/** A session asked for at `atMs`, whose runtime is yet to start. */
export const asked = (
  { runtimeId, ...of }: Asked,
  atMs: number,
): SessionState => ({
  ...of,
  runtimeId: Option.some(runtimeId),
  status: "recovering",
  quarantineReason: Option.none(),
  createdAtMs: atMs,
  updatedAtMs: atMs,
  runtimeGeneration: 0,
  checkpoint: Option.none(),
  snapshot: Option.none(),
  unrestorable: Option.none(),
  controller: Option.none(),
  observers: [],
  history: [],
  notice: Option.none(),
  kept: true,
  unreadable: Option.none(),
});

const withActor = (
  state: SessionState,
  actorId: string,
  role: SessionRole,
): SessionState => ({
  ...state,
  controller: role === "controller" ? Option.some(actorId) : state.controller,
  observers: [
    ...state.observers.filter((each) => each !== actorId),
    ...(role === "observer" ? [actorId] : []),
  ],
});

const joinedEvent = (
  { sessionId }: SessionState,
  actorId: string,
  role: SessionRole,
): SessionEvent => ({
  type: "session/actorJoined",
  sessionId,
  role,
  actorId,
});

/** The session's first runtime has started, for `actorId`, who asked for it. */
export const created = (
  state: SessionState,
  actorId: string,
  role: SessionRole,
  atMs: number,
): Change => {
  const next: SessionState = {
    ...touched(withActor(state, actorId, role), atMs),
    status: "live_idle",
  };
  return {
    state: next,
    events: [
      {
        type: "session/started",
        sessionId: state.sessionId,
        status: next.status,
      },
      joinedEvent(next, actorId, role),
    ],
  };
};

/** `actorId` takes control of it, or observes it. */
export const joined = (
  state: SessionState,
  actorId: string,
  role: SessionRole,
  atMs: number,
): Change => {
  const next = touched(withActor(state, actorId, role), atMs);
  return {
    state: next,
    events: [
      ...(role === "controller"
        ? [
            {
              type: "session/controllerChanged",
              sessionId: state.sessionId,
              actorId,
            } as const,
          ]
        : []),
      joinedEvent(next, actorId, role),
    ],
  };
};

/** `actorId` has nothing to do with it any more: as it `says` so, or as its client is gone. */
export const left = (
  state: SessionState,
  actorId: string,
  says: boolean,
  atMs: number,
): Change => {
  const { sessionId } = state;
  const controlled = Option.contains(state.controller, actorId);
  if (!says && !controlled && !state.observers.includes(actorId)) {
    return unchanged(state);
  }
  return {
    state: touched(
      {
        ...state,
        controller: controlled ? Option.none() : state.controller,
        observers: state.observers.filter((each) => each !== actorId),
      },
      atMs,
    ),
    events: [
      ...(controlled
        ? [{ type: "session/controllerChanged", sessionId } as const]
        : []),
      ...(says
        ? [{ type: "session/actorLeft", sessionId, actorId } as const]
        : []),
    ],
  };
};

/** `history`, with `exec` as it is now: one of its last, as those that change are. */
const withExec = (history: ExecHistory, exec: Exec): ExecHistory => {
  const at = history.findLastIndex(({ execId }) => execId === exec.execId);
  return at === -1 ? history : history.with(at, exec);
};

/** The execs of `state` that have yet to end, which are its last. */
export const pendingOf = ({ history }: SessionState): ExecHistory =>
  history.slice(history.findLastIndex((exec) => !isPending(exec)) + 1);

/** The exec it runs next, where it runs none. */
export const nextOf = (state: SessionState): Option.Option<Exec> =>
  Option.filter(
    Option.fromNullishOr(pendingOf(state)[0]),
    ({ status }) => status === "queued",
  );

/** It is to run `code`, which is told how the session came back. */
export const submitted = (
  state: SessionState,
  execId: string,
  code: string,
  atMs: number,
): Change =>
  unchanged({
    ...touched(state, atMs),
    notice: Option.none(),
    history: [
      ...state.history,
      {
        execId,
        code,
        status: "queued",
        submittedAtMs: Math.max(atMs, state.history.at(-1)?.submittedAtMs ?? 0),
        messages: [],
        ...Option.match(state.notice, {
          onNone: () => ({}),
          onSome: (notice) => ({ notice }),
        }),
      },
    ],
  });

/** Its runtime is given `exec`. */
export const began = (
  state: SessionState,
  exec: Exec,
  atMs: number,
): Change => {
  const running = started(exec, atMs);
  const { sessionId } = state;
  const told = become(
    touched({ ...state, history: withExec(state.history, running) }, atMs),
    "live_busy",
  );
  return {
    ...told,
    events: [
      {
        type: "exec/started",
        sessionId,
        execId: exec.execId,
        startedAtMs: running.startedAtMs ?? atMs,
      },
      ...told.events,
    ],
  };
};

/** `exec`, which it runs, has said more: what it was told of the session since it began stays. */
export const said = (state: SessionState, exec: Exec): Change => {
  const { sessionId } = state;
  const { execId } = exec;
  const before = state.history.findLast((each) => each.execId === execId);
  return {
    state: {
      ...state,
      history: withExec(
        state.history,
        before?.notice === undefined
          ? exec
          : { ...exec, notice: before.notice },
      ),
    },
    events: exec.messages
      .slice(before?.messages.length)
      .map((message) => messageEvent({ sessionId, execId }, message)),
  };
};

/** How an exec that it ran ends: by itself, or as it was interrupted, `error` the last it says. */
export interface Ending {
  readonly how: "error" | "ok" | InterruptionReason;
  readonly error?: string | undefined;
}

/** `exec`, which it ran, has ended so. */
export const finished = (
  state: SessionState,
  exec: Exec,
  { how, error }: Ending,
  atMs: number,
): Change => {
  const last =
    error === undefined
      ? exec
      : saying(exec, { kind: "error", text: error }, atMs)[0];
  const done = ended(
    last.startedAtMs === undefined ? started(last, atMs) : last,
    how,
    atMs,
  );
  return andThen(said(state, last), (next) => ({
    state: touched(
      { ...next, history: said(next, done).state.history },
      done.finishedAtMs ?? atMs,
    ),
    events: [finishedEvent(state.sessionId, done)],
  }));
};

/** It waits at its prompt again, as `reason` says where its clients are to be told why. */
export const idle = (state: SessionState, reason?: string): Change =>
  become({ ...state, quarantineReason: Option.none() }, "live_idle", reason);

/** What committed `checkpoint` makes of it. */
export const committed = (
  state: SessionState,
  { revision, updatedAtMs, codecId, byteLength }: Checkpoint,
): Change => ({
  state: touched(
    { ...state, checkpoint: Option.some({ revision, updatedAtMs }) },
    updatedAtMs,
  ),
  events: [
    {
      type: "session/checkpointCommitted",
      sessionId: state.sessionId,
      checkpointRevision: revision,
      codecId,
      byteLength,
    },
  ],
});

/** Execs that were yet to end are interrupted, as what would have run them is gone. */
export const unrun = (
  state: SessionState,
  reason: InterruptionReason,
  atMs: number,
): Change =>
  pendingOf(state).length === 0
    ? unchanged(state)
    : unchanged(
        touched(
          { ...state, history: interrupted(state.history, reason, atMs) },
          atMs,
        ),
      );

/** It runs nothing any more, as `reason` says, until it is closed. */
export const quarantined = (
  state: SessionState,
  reason: string,
  atMs: number,
): Change =>
  andThen(unrun(state, "runtime_stopped", atMs), (next) => {
    const told = become(touched(next, atMs), "quarantined", reason);
    return {
      state: {
        ...told.state,
        quarantineReason: Option.some(reason),
        snapshot: Option.none(),
      },
      events: [
        {
          type: "session/quarantined",
          sessionId: state.sessionId,
          reason,
        },
        ...told.events,
      ],
    };
  });

/** What kept it from running is not all: `more` came of that. */
export const quarantinedMore = (state: SessionState, more: string): Change =>
  unchanged({
    ...state,
    quarantineReason: Option.some(
      `${Option.getOrElse(state.quarantineReason, () => "session quarantined")}\n${more}`,
    ),
  });

/** Its exec did not commit its checkpoint, as `reason` says. */
export const notCommitted = (
  state: SessionState,
  execId: string,
  reason: string,
  atMs: number,
): Change => {
  const next = quarantined(state, reason, atMs);
  return {
    ...next,
    events: [
      {
        type: "session/checkpointFailed",
        sessionId: state.sessionId,
        execId,
        reason,
      },
      ...next.events,
    ],
  };
};

/** Tells `notice` to the next exec it runs, which is waiting, or yet to be submitted. */
export const telling = (state: SessionState, notice: ExecNotice): Change => {
  const next = pendingOf(state)[0];
  return unchanged(
    next === undefined
      ? { ...state, notice: Option.some(notice) }
      : { ...state, history: withExec(state.history, { ...next, notice }) },
  );
};

/** It came back whole, with the sandbox: what it runs, or runs next, is told. */
export const restoredWithin = (
  state: SessionState,
  notice: ExecNotice,
): Change =>
  telling(
    state,
    noticeAfter(
      Option.match(Option.fromNullishOr(pendingOf(state)[0]), {
        onNone: () => state.notice,
        onSome: (exec) => Option.fromNullishOr(exec.notice),
      }),
      notice,
    ),
  );

/** Its runtime has ended, as `reason` says, and is to be started again. */
export const runtimeLost = (
  state: SessionState,
  reason: string,
  atMs: number,
): Change => become(touched(state, atMs), "recovering", reason);

/** A runtime of its own has started. */
export const hosted = (state: SessionState): Change =>
  unchanged({ ...state, runtimeGeneration: state.runtimeGeneration + 1 });

/** Its process snapshot is spent, whatever came of it. */
export const spent = (state: SessionState): Change =>
  unchanged({ ...state, snapshot: Option.none() });

/** It is to come back, from what was kept of it. */
export const recovering = (state: SessionState, atMs: number): Change => {
  const told = become(touched(state, atMs), "recovering");
  return {
    ...told,
    events: [
      {
        type: "session/recoveryStarted",
        sessionId: state.sessionId,
        runtimeGeneration: state.runtimeGeneration + 1,
      },
      ...told.events,
    ],
  };
};

/** It came back: whole, from its process snapshot, or else from its checkpoint. */
export const recovered = (
  state: SessionState,
  returnedFrom: "checkpoint" | "process_snapshot",
  atMs: number,
): Change => {
  const told = idle(touched(state, atMs));
  return {
    state: {
      ...told.state,
      unrestorable: Option.none(),
      notice: Option.some(
        returnedFrom === "checkpoint"
          ? Option.match(state.unrestorable, {
              onNone: () => ({ returnedFrom }),
              onSome: (unrestorable) => ({ returnedFrom, unrestorable }),
            })
          : { returnedFrom },
      ),
    },
    events: [
      {
        type: "session/recoveryFinished",
        sessionId: state.sessionId,
        runtimeGeneration: state.runtimeGeneration,
      },
      ...told.events,
    ],
  };
};

/** Its runtime was started again, as `reason` says. */
export const recycled = (
  state: SessionState,
  reason: string,
  atMs: number,
): Change => {
  const told = idle(touched(state, atMs), reason);
  return {
    ...told,
    events: [
      {
        type: "session/runtimeRecycled",
        sessionId: state.sessionId,
        runtimeGeneration: state.runtimeGeneration,
        reason: "recycle",
      },
      ...told.events,
    ],
  };
};

/** Its server stops, and it waits for the next: `lost` why it will not come back, where it will not. */
export const suspended = (
  state: SessionState,
  lost: Option.Option<string>,
  atMs: number,
): SessionState => ({
  ...touched(state, atMs),
  status: Option.isSome(lost) ? "quarantined" : "suspended",
  quarantineReason: lost,
});

/** It is closed, or goes to make room for another. */
export const closed = (
  state: SessionState,
  reason: "closed" | "evicted",
  atMs: number,
): Change => ({
  state: {
    ...touched(unrun(state, "controller_request", atMs).state, atMs),
    status: "closed",
    quarantineReason: Option.none(),
    snapshot: Option.none(),
  },
  events: [{ type: "session/closed", sessionId: state.sessionId, reason }],
});

/** What the catalog keeps of it: nothing of one whose runtime is not known. */
export const entryOf = (state: SessionState): Option.Option<CatalogEntry> =>
  Option.map(state.runtimeId, (runtimeId) => ({
    sessionId: state.sessionId,
    runtimeId,
    title: state.title,
    cwd: state.cwd,
    status: state.status,
    durabilityMode: state.durabilityMode,
    runtimeGeneration: state.runtimeGeneration,
    createdAtMs: state.createdAtMs,
    updatedAtMs: state.updatedAtMs,
    closed: state.status === "closed",
    cols: state.cols,
    rows: state.rows,
    ...Option.match(state.quarantineReason, {
      onNone: () => ({}),
      onSome: (quarantineReason) => ({ quarantineReason }),
    }),
    ...Option.match(state.checkpoint, {
      onNone: () => ({}),
      onSome: ({ revision, updatedAtMs }) => ({
        checkpointRevision: revision,
        checkpointUpdatedAtMs: updatedAtMs,
      }),
    }),
    ...Option.match(state.snapshot, {
      onNone: () => ({}),
      onSome: (processSnapshot) => ({ processSnapshot }),
    }),
  }));

export const summaryOf = (state: SessionState): SessionSummary => ({
  sessionId: state.sessionId,
  runtimeId: Option.getOrUndefined(state.runtimeId),
  title: state.title,
  cwd: state.cwd,
  status: state.status,
  quarantineReason: Option.getOrUndefined(state.quarantineReason),
  createdAtMs: state.createdAtMs,
  updatedAtMs: state.updatedAtMs,
  controllerActorId: Option.getOrUndefined(state.controller),
  observerActorIds: state.observers,
  historyLength: state.history.length,
});

export const detailOf = (state: SessionState): SessionDetail => {
  const pending = pendingOf(state);
  return {
    ...summaryOf(state),
    activeExecId: pending.find(({ status }) => status === "running")?.execId,
    queuedExecIds: pending.flatMap(({ status, execId }) =>
      status === "queued" ? [execId] : [],
    ),
    latestExecId: state.history.at(-1)?.execId,
    execCount: state.history.length,
  };
};
