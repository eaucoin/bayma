/** What happens to sessions, as their clients are told of it. */
import {
  type Exec,
  type ExecEnd,
  type ExecMessage,
  type ImageMimeType,
  type MessageKind,
} from "./exec.ts";
import { type SessionRole, type SessionStatus } from "./session.ts";

interface OfSession {
  readonly sessionId: string;
}

interface OfExec extends OfSession {
  readonly execId: string;
}

interface OfMessage extends OfExec {
  readonly seq: number;
  readonly messageId: string;
}

export type SessionEvent =
  | (OfExec & {
      readonly type: "exec/finished";
      readonly status: ExecEnd;
      readonly durationMs: number;
      readonly messageCount: number;
    })
  | (OfExec & {
      readonly type: "exec/ptyDelta";
      readonly seq: number;
      readonly channel: "pty";
      readonly dataBase64: string;
    })
  | (OfExec & { readonly type: "exec/started"; readonly startedAtMs: number })
  | (OfMessage & {
      readonly type: "exec/image";
      readonly mimeType: ImageMimeType;
      readonly byteLength: number;
    })
  | (OfMessage & {
      readonly type: `exec/${Exclude<MessageKind, "image">}`;
      readonly text: string;
    })
  | (OfSession & {
      readonly type: "session/actorJoined";
      readonly role: SessionRole;
      readonly actorId: string;
    })
  | (OfSession & {
      readonly type: "session/actorLeft";
      readonly actorId: string;
    })
  | (OfSession & {
      readonly type: "session/checkpointCommitted";
      readonly checkpointRevision: string;
      readonly codecId: string;
      readonly byteLength: number;
    })
  | (OfSession & {
      readonly type: "session/checkpointFailed";
      readonly execId?: string | undefined;
      readonly reason: string;
    })
  | (OfSession & {
      readonly type:
        "session/closed" | "session/evictionScheduled" | "session/quarantined";
      readonly reason: string;
    })
  | (OfSession & {
      readonly type: "session/controllerChanged";
      readonly actorId?: string | undefined;
    })
  | (OfSession & {
      readonly type: "session/recoveryFinished" | "session/recoveryStarted";
      readonly runtimeGeneration: number;
    })
  | (OfSession & {
      readonly type: "session/runtimeRecycled";
      readonly runtimeGeneration: number;
      readonly reason: string;
    })
  | (OfSession & {
      readonly type: "session/started";
      readonly status: SessionStatus;
    })
  | (OfSession & {
      readonly type: "session/statusChanged";
      readonly status: SessionStatus;
      readonly reason?: string | undefined;
    })
  | {
      readonly type: "session/pressureWarning";
      readonly liveSessions: number;
      readonly maxSessions: number;
    };

/** An event, and when it was told, among those a log keeps. */
export interface LoggedEvent {
  readonly seq: number;
  readonly occurredAtMs: number;
  readonly event: SessionEvent;
}

/** What tells of a message of an exec. An image is announced; its bytes are read from its resource. */
export const messageEvent = (
  { sessionId, execId }: OfExec,
  message: ExecMessage,
): SessionEvent => {
  const { seq, messageId } = message;
  const of = { sessionId, execId, seq, messageId };
  return message.kind === "image"
    ? { type: "exec/image", ...of, ...message.image }
    : { type: `exec/${message.kind}`, ...of, text: message.text };
};

/** What tells of the end of an exec, which has ended. */
export const finishedEvent = (sessionId: string, exec: Exec): SessionEvent => ({
  type: "exec/finished",
  sessionId,
  execId: exec.execId,
  status:
    exec.status === "ok" || exec.status === "error"
      ? exec.status
      : "interrupted",
  durationMs: exec.durationMs ?? 0,
  messageCount: exec.messages.length,
});
