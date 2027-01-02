/** A session as its tools tell of it. */
import {
  PersistedId,
  RuntimeId,
  SessionStatus,
  type SessionSummary,
} from "@bayma/model";
import { Schema } from "effect";

const Millis = Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0));

const fields = {
  title: Schema.String,
  cwd: Schema.String.check(Schema.isMinLength(1)),
  status: SessionStatus,
  quarantine_reason: Schema.optionalKey(Schema.String),
  created_at_ms: Millis,
  updated_at_ms: Millis,
  controller_actor_id: Schema.optionalKey(Schema.String),
  observer_actor_ids: Schema.Array(Schema.String),
  history_length: Schema.Int.check(
    Schema.isGreaterThanOrEqualTo(0),
    Schema.isLessThanOrEqualTo(Number.MAX_SAFE_INTEGER),
  ),
};

export const SessionAnswer = Schema.Struct({
  session: Schema.Struct({
    session_id: PersistedId,
    runtime: Schema.optionalKey(RuntimeId),
    ...fields,
  }),
});
export type SessionAnswer = typeof SessionAnswer.Type;

/** That of one just created, which has a runtime. */
export const CreatedSession = Schema.Struct({
  session: Schema.Struct({
    session_id: PersistedId,
    runtime: RuntimeId,
    ...fields,
  }),
});

export const projected = ({
  sessionId,
  runtimeId,
  title,
  cwd,
  status,
  quarantineReason,
  createdAtMs,
  updatedAtMs,
  controllerActorId,
  observerActorIds,
  historyLength,
}: SessionSummary): SessionAnswer => ({
  session: {
    session_id: sessionId,
    ...(runtimeId !== undefined && { runtime: runtimeId }),
    title,
    cwd,
    status,
    ...(quarantineReason !== undefined && {
      quarantine_reason: quarantineReason,
    }),
    created_at_ms: createdAtMs,
    updated_at_ms: updatedAtMs,
    ...(controllerActorId !== undefined && {
      controller_actor_id: controllerActorId,
    }),
    observer_actor_ids: observerActorIds,
    history_length: historyLength,
  },
});
