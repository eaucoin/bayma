/** An exec: code a session ran, and what it said, in the order it did. */
import { Option, Schema } from "effect";

import { PersistedId } from "./ids.ts";

export const Millis = Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0));
const Count = Schema.Int.check(Schema.isGreaterThan(0));

export const ExecStatus = Schema.Literals([
  "queued",
  "running",
  "ok",
  "error",
  "interrupted",
]);
export type ExecStatus = typeof ExecStatus.Type;

/** How an exec ends. */
export type ExecEnd = Exclude<ExecStatus, "queued" | "running">;

export const InterruptionReason = Schema.Literals([
  "controller_request",
  "server_restart",
  "runtime_stopped",
]);
export type InterruptionReason = typeof InterruptionReason.Type;

/** The image formats an exec can show, each as its media type. */
export const ImageMimeType = Schema.Literals([
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
]);
export type ImageMimeType = typeof ImageMimeType.Type;

/** An image an exec showed; its bytes are kept beside the exec's history. */
export const ExecImage = Schema.Struct({
  mimeType: ImageMimeType,
  byteLength: Count,
});
export type ExecImage = typeof ExecImage.Type;

const TextKind = Schema.Literals(["stdout", "stderr", "result", "error"]);

const MessageFields = { seq: Count, messageId: Schema.NonEmptyString };

/** What an exec said: text, or an image it showed. */
export const ExecMessage = Schema.Union([
  Schema.Struct({
    ...MessageFields,
    kind: TextKind,
    text: Schema.String,
    occurredAtMs: Millis,
  }),
  Schema.Struct({
    ...MessageFields,
    kind: Schema.Literal("image"),
    text: Schema.Literal(""),
    occurredAtMs: Millis,
    image: ExecImage,
  }),
]);
export type ExecMessage = typeof ExecMessage.Type;
export type MessageKind = ExecMessage["kind"];

/** How a session came back after the server that ran it stopped. */
export type RecoverySource = "checkpoint" | "process_snapshot";

/**
 * How a session came back: as a session does after its server stopped, or whole, with the sandbox
 * bayma runs in, from a snapshot of the sandbox, or its runtime started again, as it outgrew the
 * runtime memory budget, as the kernel killed it for its memory, as it ended otherwise, a cell
 * exiting or crashing it, or as an interrupt could stop its exec no other way.
 */
export const SessionReturn = Schema.Literals([
  "process_snapshot",
  "checkpoint",
  "sandbox_snapshot",
  "memory_budget",
  "memory_kill",
  "runtime_exit",
  "interrupt",
]);
export type SessionReturn = typeof SessionReturn.Type;

const RestartFrom = Schema.Literals(["checkpoint", "fresh"]);

/**
 * What a runtime started again came back from: its session's checkpoint, committed at
 * `checkpointAtMs`, or afresh, as one that committed none does.
 */
export const Restart = Schema.Struct({
  from: RestartFrom,
  checkpointAtMs: Schema.optionalKey(Millis),
});
export type Restart = typeof Restart.Type;

/**
 * A host started again as it came to hold more of its own than the server's runtime memory budget
 * past what it held as it started.
 */
export const OutgrownBudget = Schema.Struct({
  grewBytes: Count,
  budgetBytes: Count,
  /** What the runtime keeps of each cell, where it keeps something. */
  keepsOfEachCell: Schema.optionalKey(Schema.String),
  from: RestartFrom,
  /**
   * Where the host restored from the checkpoint already held more than the budget past what it
   * started with, how much more: the budget stands down for the session until it is closed.
   */
  stoodDownBytes: Schema.optionalKey(Count),
});
export type OutgrownBudget = typeof OutgrownBudget.Type;

/** What an exec is told of how its session came back before it ran. */
export const ExecNotice = Schema.Struct({
  returnedFrom: SessionReturn,
  /** For `sandbox_snapshot`, when it was taken, where bayma knows. */
  snapshotAtMs: Schema.optionalKey(Millis),
  /** For `sandbox_snapshot`, why the sandbox was stopped before, as its host said it, where it did. */
  stopReason: Schema.optionalKey(Schema.String),
  /**
   * For `checkpoint`, why the session's process snapshot could not be restored here, where it had
   * one that could not: the live state it held is what the session lost. The exec's result tells it,
   * and no history is written with it, as a bayma from before notices said it reads none that holds it.
   */
  unrestorable: Schema.optionalKey(Schema.String),
  /** For `memory_budget`. */
  memory: Schema.optionalKey(OutgrownBudget),
  /** For `memory_kill`: the limit it ran out of, null for none, and what it came back from. */
  memoryKill: Schema.optionalKey(
    Schema.Struct({ limit: Schema.NullOr(Schema.String), ...Restart.fields }),
  ),
  /** For `runtime_exit` and `interrupt`. */
  restart: Schema.optionalKey(Restart),
});
export type ExecNotice = typeof ExecNotice.Type;

const ExecFields = Schema.Struct({
  execId: PersistedId,
  code: Schema.String,
  status: ExecStatus,
  submittedAtMs: Millis,
  startedAtMs: Schema.optionalKey(Millis),
  finishedAtMs: Schema.optionalKey(Millis),
  durationMs: Schema.optionalKey(Millis),
  interruptionReason: Schema.optionalKey(InterruptionReason),
  /**
   * How the session came back, told to the first exec it runs since, or to the exec it was running
   * when the sandbox was snapshotted.
   */
  notice: Schema.optionalKey(ExecNotice),
  messages: Schema.Array(ExecMessage),
});
export type Exec = typeof ExecFields.Type;

/** Whether an exec has yet to end: queued, or running. */
export const isPending = ({ status }: Pick<Exec, "status">): boolean =>
  status === "queued" || status === "running";

/** What an exec's duration is counted from. */
const began = ({ startedAtMs, submittedAtMs }: Exec): number =>
  startedAtMs ?? submittedAtMs;

/** What `exec` lasted, which ended at `finishedAtMs`: nothing, where it never started. */
const lasted = (exec: Exec, finishedAtMs: number): number =>
  exec.startedAtMs === undefined ? 0 : finishedAtMs - exec.startedAtMs;

/** What of `exec` disagrees with the rest of it. */
const disagreement = (exec: Exec): string | undefined => {
  const { status, startedAtMs, finishedAtMs, durationMs, messages } = exec;
  const ended = !isPending(exec);
  if (
    ended !== (finishedAtMs !== undefined) ||
    ended !== (durationMs !== undefined)
  ) {
    return "terminal state and completion fields disagree";
  }
  if ((status === "interrupted") !== (exec.interruptionReason !== undefined)) {
    return "interruption state and reason disagree";
  }
  if (
    status !== "interrupted" &&
    (status === "queued") !== (startedAtMs === undefined)
  ) {
    return "start fields disagree with status";
  }
  if (
    began(exec) < exec.submittedAtMs ||
    (finishedAtMs !== undefined &&
      (finishedAtMs < began(exec) || durationMs !== lasted(exec, finishedAtMs)))
  ) {
    return "timing fields disagree";
  }
  let previousAtMs = began(exec);
  for (const [index, { seq, messageId, occurredAtMs }] of messages.entries()) {
    if (
      seq !== index + 1 ||
      occurredAtMs < previousAtMs ||
      occurredAtMs > (finishedAtMs ?? Infinity)
    ) {
      return "messages are not a unique contiguous temporal sequence";
    }
    if (messageId !== `${exec.execId}_${seq}`) {
      return `message ${seq} has a noncanonical message id`;
    }
    previousAtMs = occurredAtMs;
  }
  return status === "queued" && messages.length > 0
    ? "may not contain messages while it is queued"
    : undefined;
};

export const Exec = ExecFields.check(
  Schema.makeFilter((exec) => {
    const wrong = disagreement(exec);
    return wrong === undefined ? undefined : `exec ${exec.execId}: ${wrong}`;
  }),
);

/** Every exec of a session, in the order they were submitted. */
export const ExecHistory = Schema.Array(Exec).check(
  Schema.makeFilter((execs) => {
    const ids = new Set(execs.map(({ execId }) => execId));
    if (ids.size !== execs.length) {
      return "exec history contains duplicate exec ids";
    }
    return execs.every(
      ({ submittedAtMs }, index) =>
        submittedAtMs >= (execs[index - 1]?.submittedAtMs ?? 0),
    )
      ? undefined
      : "exec history is not ordered by nondecreasing submission time";
  }),
);
export type ExecHistory = typeof ExecHistory.Type;

/** The time `observedAtMs` is for what comes of `exec`: after what came of it before, whatever the clock says. */
export const timeIn = (exec: Exec, observedAtMs: number): number =>
  Math.max(observedAtMs, began(exec), exec.messages.at(-1)?.occurredAtMs ?? 0);

/** `exec`, started at `atMs`. */
export const started = (exec: Exec, atMs: number): Exec => ({
  ...exec,
  status: "running",
  startedAtMs: Math.max(atMs, exec.submittedAtMs),
});

/** What an exec says. */
export type Said =
  | {
      readonly kind: "image";
      readonly text: "";
      readonly image: ExecImage;
    }
  | { readonly kind: typeof TextKind.Type; readonly text: string };

/** `exec`, having `said` something at `atMs`, and the message that says so. */
export const saying = (
  exec: Exec,
  said: Said,
  atMs: number,
): readonly [Exec, ExecMessage] => {
  const seq = exec.messages.length + 1;
  const of = { seq, messageId: `${exec.execId}_${seq}` };
  const occurredAtMs = Math.min(
    timeIn(exec, atMs),
    exec.finishedAtMs ?? Infinity,
  );
  // In the order its clients have always had them in.
  const message: ExecMessage =
    said.kind === "image"
      ? { ...of, kind: said.kind, text: "", occurredAtMs, image: said.image }
      : { ...of, kind: said.kind, text: said.text, occurredAtMs };
  return [{ ...exec, messages: [...exec.messages, message] }, message];
};

/** `exec`, ended at `atMs` so, and why where it was interrupted. */
export const ended = (
  exec: Exec,
  how: "error" | "ok" | InterruptionReason,
  atMs: number,
): Exec => {
  const finishedAtMs = timeIn(exec, atMs);
  return {
    ...exec,
    finishedAtMs,
    durationMs: lasted(exec, finishedAtMs),
    ...(how === "ok" || how === "error"
      ? { status: how }
      : { status: "interrupted", interruptionReason: how }),
  };
};

/** `execs`, those of them that had yet to end ended at `atMs`, as what ran them is gone. */
export const interrupted = (
  execs: ExecHistory,
  reason: InterruptionReason,
  atMs: number,
): ExecHistory =>
  execs.map((exec) => (isPending(exec) ? ended(exec, reason, atMs) : exec));

/**
 * What an exec is told of how its session came back, told `earlier` and now `notice`: a sandbox's
 * latest restore, unless the session lost more than a restore of the sandbox loses.
 */
export const noticeAfter = (
  earlier: Option.Option<ExecNotice>,
  notice: ExecNotice,
): ExecNotice =>
  Option.getOrElse(
    Option.filter(
      earlier,
      ({ returnedFrom }) => returnedFrom !== "sandbox_snapshot",
    ),
    () => notice,
  );
