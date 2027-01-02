/** A language that sessions run. */
import {
  type CheckpointCodec,
  MESSAGE_BYTES,
  type RuntimeId,
} from "@bayma/model";
import { type Payload, type PayloadInvalid } from "@bayma/payload";
import { type Program } from "@bayma/process";
import { type RuntimeProfile, type Starting } from "@bayma/runtime-host";
import { RuntimeFailed, type Running } from "@bayma/sessions";
import {
  Effect,
  FileSystem,
  Option,
  type Path,
  type PlatformError,
} from "effect";

import { type Cache } from "./cache.ts";
import { type ExecFiles } from "./exec-files.ts";

/** What a language is run with. */
export type Around = Cache | FileSystem.FileSystem | Path.Path | Payload;

/** Why one is not run, or not given code. */
export type Refusal =
  PayloadInvalid | PlatformError.PlatformError | RuntimeFailed;

/** What a runtime is started as, and the variables it is given besides what every one is. */
export type Launch = Program & {
  readonly env: Readonly<Record<string, string>>;
};

export interface Language {
  readonly runtimeId: RuntimeId;
  /** What its sessions are called, to a person. */
  readonly displayName: string;
  /** What the model is told of it, under its name. */
  readonly heading: string;
  readonly description: string;
  /** What its checkpoints may be encoded with. */
  readonly checkpointCodecs: ReadonlyArray<CheckpointCodec>;
  /**
   * What its runtime keeps of every cell it runs, for as long as it runs, where it keeps something, so
   * that its memory grows with the session's cells without bound: the server's runtime memory budget
   * covers such a runtime unless told otherwise, and its notice says what it keeps.
   */
  readonly keepsOfEachCell: Option.Option<string>;
  /** Code whose result is 42, which one that works gives. */
  readonly probe: string;
  /** How its runtime is run. */
  readonly profile: Omit<RuntimeProfile, "command"> & {
    readonly command: (
      starting: Starting,
    ) => Effect.Effect<Launch, Refusal, Around>;
  };
  /** What its runtime may prompt with. */
  readonly prompts: ReadonlyArray<string>;
  /**
   * Puts what is to be run in `files`, each envelope of it to begin with `prefix`: what the runtime is
   * written for it to run that.
   */
  readonly submit: (
    running: Running,
    files: ExecFiles,
    prefix: string,
  ) => Effect.Effect<string, Refusal, Around>;
  /** What a runtime of it that has ended left in its scratch directory that a save may map. */
  readonly leftBehind?: (
    scratchDir: string,
    pid: number,
  ) => Effect.Effect<ReadonlyArray<string>, never, Around>;
}

/** What bayma's own hosts prompt with, which wait for a line at it, and how that is matched. */
export const PROMPT = "BAYMA> ";
export const PROMPT_LINE = /(?:^|[\r\n])BAYMA> /gu;

/** The version of what bayma's own hosts are given an exec as, which they refuse any other than. */
export const SPEC_VERSION = 1;

/**
 * The longest message bayma's own hosts say, in bytes: enough below what bayma takes of one that
 * what a host leaves out of it is all that is left out.
 */
export const HOST_MESSAGE_BYTES = MESSAGE_BYTES - 4096;

/** What bayma's own hosts that can be interrupted are asked, to tell that they run cells again. */
export const probing = (nonce: string) => ({
  input: `:probe ${nonce}\n`,
  expectedOutput: `__BAYMA_READY_${nonce}__`,
});

/** What each of bayma's own hosts is told of an exec, in a file of JSON. */
interface Submission {
  readonly event_prefix: string;
  readonly code: string;
  readonly durability_mode: string;
}

/** Has one of bayma's own hosts run what `submission` says: what it is written. */
export const execute = Effect.fnUntraced(function* (
  files: ExecFiles,
  submission: Submission,
) {
  const fs = yield* FileSystem.FileSystem;
  const file = files.at("submission.json");
  yield* fs.writeFileString(file, JSON.stringify(submission));
  return `:exec ${file}\n`;
});

/** Refuses a checkpoint encoded as no checkpoint of `language`, one or more, is. */
export const unsupported = (language: string, payloadKind: string) =>
  new RuntimeFailed({
    reason: `${language} does not support checkpoint payload kind ${payloadKind}`,
  });

/** The JSON that what is running is given of its session's checkpoint, if it has one. */
export const checkpointJson = (
  language: string,
  { checkpoint }: Running,
): Effect.Effect<string | null, Refusal, FileSystem.FileSystem> =>
  Effect.gen(function* () {
    if (Option.isNone(checkpoint)) {
      return null;
    }
    const { manifest, payload } = checkpoint.value;
    if (manifest.payloadKind === "json-inline") {
      return JSON.stringify(manifest.inlineJson);
    }
    if (manifest.payloadKind === "text-sidecar" && Option.isSome(payload)) {
      const fs = yield* FileSystem.FileSystem;
      return yield* fs.readFileString(payload.value);
    }
    return yield* unsupported(language, manifest.payloadKind);
  });
