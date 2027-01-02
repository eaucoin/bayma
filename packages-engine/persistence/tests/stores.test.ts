/** What is kept of sessions, and what of it is refused, as its files are. */
import { type Exec } from "@bayma/model";
import { expect, live } from "@bayma/testing";
import { Effect, FileSystem, Option, type Schema } from "effect";

import {
  Catalog,
  type CatalogEntry,
  Checkpoints,
  Histories,
} from "../src/index.ts";
import { files, kept, parsed } from "./support.ts";

const entry: CatalogEntry = {
  sessionId: "sess_kept",
  runtimeId: "python",
  title: "kept",
  cwd: "/work",
  status: "suspended",
  durabilityMode: "checkpointed",
  runtimeGeneration: 2,
  createdAtMs: 10,
  updatedAtMs: 20,
  closed: false,
  cols: 80,
  rows: 24,
};

const processSnapshot = {
  pid: 4100,
  maxPid: 4142,
  stdio: ["socket:[11]", "pipe:[12]", "pipe:[13]"],
  stdioFds: [0, 1, 2],
  bootId: "boot",
  baymaVersion: "0.0.1",
  createdAtMs: 15,
} as const;

live(
  "the catalog lists the sessions written to it, as they were created",
  kept(
    Effect.gen(function* () {
      const catalog = yield* Catalog;
      const first = {
        ...entry,
        sessionId: "sess_zz",
        createdAtMs: 5,
        processSnapshot,
      };
      yield* catalog.write(entry);
      yield* catalog.write(first);
      expect(yield* catalog.list).toEqual({
        entries: [first, entry],
        unreadable: [],
      });
      yield* catalog.remove(entry.sessionId);
      yield* catalog.remove("sess_never_there");
      expect(yield* catalog.list).toEqual({ entries: [first], unreadable: [] });
      expect(yield* (yield* files).names("sessions")).toEqual(["sess_zz.json"]);
    }),
  ),
);

for (const [what, schemaVersion] of [
  ["before versions were said", {}],
  ["version 2", { schemaVersion: 2 }],
] as const) {
  live(
    `an entry of ${what} is read as the current one`,
    kept(
      Effect.gen(function* () {
        yield* (yield* files).write(
          JSON.stringify({ ...schemaVersion, ...entry }),
          "sessions",
          "sess_kept.json",
        );
        expect((yield* (yield* Catalog).list).entries).toEqual([entry]);
      }),
    ),
  );
}

live(
  "an entry that cannot be is listed as unreadable, and why, and the others are read",
  kept(
    Effect.gen(function* () {
      const { write } = yield* files;
      const catalog = yield* Catalog;
      yield* catalog.write(entry);
      const wrong: ReadonlyArray<readonly [change: object, why: string]> = [
        [{ closed: true }, "catalog closed flag and status disagree"],
        [{ checkpointRevision: "ckpt_1" }, "must appear together"],
        [{ status: "quarantined" }, "require a reason"],
        [{ quarantineReason: "why" }, "only quarantined catalog entries"],
        [
          { durabilityMode: "ephemeral", processSnapshot },
          "ephemeral catalog entries may not claim a process snapshot",
        ],
        [
          {
            durabilityMode: "ephemeral",
            checkpointRevision: "ckpt_1",
            checkpointUpdatedAtMs: 1,
          },
          "may not claim a checkpoint",
        ],
        [{ updatedAtMs: 1 }, "precedes creation time"],
        [
          { checkpointRevision: "ckpt_1", checkpointUpdatedAtMs: 21 },
          "precedes its checkpoint time",
        ],
        [
          { processSnapshot: { ...processSnapshot, maxPid: 1 } },
          "a process snapshot's highest PID precedes its root's",
        ],
        [
          { sessionId: "sess_other" },
          "catalog session id sess_other does not match filename",
        ],
        [{ schemaVersion: 4 }, "schemaVersion"],
        [{ unknown: 1 }, "unknown"],
        [{ runtimeId: "cobol" }, "runtimeId"],
      ];
      for (const [index, [change]] of wrong.entries()) {
        const sessionId = `sess_wrong_${String(index).padStart(2, "0")}`;
        yield* write(
          JSON.stringify({ schemaVersion: 3, ...entry, sessionId, ...change }),
          "sessions",
          `${sessionId}.json`,
        );
      }
      const { entries, unreadable } = yield* catalog.list;
      expect(entries).toEqual([entry]);
      expect(
        unreadable.map(({ sessionId, named }) => [sessionId, named]),
      ).toEqual(
        wrong.map((_, index) => [
          `sess_wrong_${String(index).padStart(2, "0")}`,
          true,
        ]),
      );
      for (const [index, [, why]] of wrong.entries()) {
        expect(unreadable[index]?.reason).toContain(why);
      }
    }),
  ),
);

live(
  "a file whose name is no session's is unreadable under a name of its own, by which it is removed",
  kept(
    Effect.gen(function* () {
      const { write, names } = yield* files;
      const catalog = yield* Catalog;
      yield* write("{}", "sessions", "not safe.json");
      const [found] = (yield* catalog.list).unreadable;
      expect(found?.sessionId).toMatch(/^corrupt_catalog_[0-9a-f]{64}$/u);
      expect(found).toMatchObject({
        file: "not safe.json",
        named: false,
        reason:
          'catalog filename "not safe.json" does not contain a safe persisted session ID',
      });
      yield* found === undefined
        ? Effect.void
        : catalog.removeUnreadable(found);
      expect(yield* names("sessions")).toEqual([]);
    }),
  ),
);

const exec: Exec = {
  execId: "exec_1",
  code: "1 + 1",
  status: "ok",
  submittedAtMs: 1,
  startedAtMs: 2,
  finishedAtMs: 5,
  durationMs: 3,
  messages: [
    {
      seq: 1,
      messageId: "exec_1_1",
      kind: "result",
      text: "2",
      occurredAtMs: 3,
    },
    {
      seq: 2,
      messageId: "exec_1_2",
      kind: "image",
      text: "",
      occurredAtMs: 4,
      image: { mimeType: "image/png", byteLength: 3 },
    },
  ],
};

live(
  "a history is read as it was written, without what an earlier bayma could not read",
  kept(
    Effect.gen(function* () {
      const histories = yield* Histories;
      expect(yield* histories.read("sess_none")).toEqual([]);
      const told: Exec = {
        ...exec,
        execId: "exec_2",
        messages: [],
        notice: { returnedFrom: "checkpoint", unrestorable: "why" },
      };
      yield* histories.write("sess_kept", [exec, told]);
      expect(yield* histories.read("sess_kept")).toEqual([
        exec,
        { ...told, notice: { returnedFrom: "checkpoint" } },
      ]);

      yield* histories.writeImage(
        "sess_kept",
        "exec_1_2",
        new Uint8Array([1, 2, 3]),
      );
      expect(yield* histories.readImage("sess_kept", "exec_1_2")).toEqual(
        new Uint8Array([1, 2, 3]),
      );
      yield* histories.remove("sess_kept");
      expect(yield* histories.read("sess_kept")).toEqual([]);
      const { names } = yield* files;
      expect(yield* names("images")).toEqual([]);
      expect(yield* names("histories")).toEqual([]);
    }),
  ),
);

live(
  "a history that cannot be is refused, and why",
  kept(
    Effect.gen(function* () {
      const { write } = yield* files;
      const histories = yield* Histories;
      const wrong: ReadonlyArray<
        readonly [history: ReadonlyArray<unknown>, why: string]
      > = [
        [
          [{ ...exec, finishedAtMs: undefined, durationMs: undefined }],
          "terminal state and completion fields disagree",
        ],
        [
          [{ ...exec, interruptionReason: "runtime_stopped" }],
          "interruption state and reason disagree",
        ],
        [
          [{ ...exec, startedAtMs: undefined, durationMs: 4 }],
          "start fields disagree with status",
        ],
        [[{ ...exec, durationMs: 4 }], "timing fields disagree"],
        [
          [{ ...exec, messages: exec.messages.toReversed() }],
          "unique contiguous temporal sequence",
        ],
        [[{ ...exec, execId: "exec_9" }], "noncanonical message id"],
        [
          [
            {
              ...exec,
              messages: exec.messages.map((message) => ({
                ...message,
                image: undefined,
              })),
            },
          ],
          "image",
        ],
        [[exec, exec], "duplicate exec ids"],
        [
          [
            { ...exec, submittedAtMs: 2 },
            { ...exec, execId: "exec_0", messages: [] },
          ],
          "nondecreasing submission time",
        ],
      ];
      for (const [history, why] of wrong) {
        yield* write(
          JSON.stringify({ history }),
          "histories",
          "sess_wrong.json",
        );
        const refused = yield* Effect.flip(histories.read("sess_wrong"));
        expect(refused.message).toContain(why);
      }
    }),
  ),
);

const sidecar = (payloadPath: string) => ({
  runtimeId: "python",
  codecId: "pickle",
  codecVersion: 1,
  payloadKind: "binary-sidecar" as const,
  payloadPath,
});

const json = (inlineJson: unknown) => ({
  runtimeId: "bun",
  codecId: "json-v1",
  codecVersion: 1,
  payloadKind: "json-inline" as const,
  inlineJson,
});

live(
  "a checkpoint of JSON is read as it was committed, in place of the one before it, and never from before it",
  kept(
    Effect.gen(function* () {
      const checkpoints = yield* Checkpoints;
      const { write, read, names } = yield* files;
      expect(yield* checkpoints.read("sess_kept")).toEqual(Option.none());
      const first = yield* checkpoints.commit(
        "sess_kept",
        json({ answer: 41 }),
      );
      const manifest = yield* parsed(
        yield* read("checkpoints", "sess_kept", "manifest.json"),
      );
      // The clock of another machine, which was ahead of this one.
      yield* write(
        JSON.stringify(manifest).replace(
          /"updatedAtMs":\d+/u,
          '"updatedAtMs":9000000000000000',
        ),
        "checkpoints",
        "sess_kept",
        "manifest.json",
      );
      const second = yield* checkpoints.commit("sess_kept", json(undefined));
      expect(second.manifest).toMatchObject({
        inlineJson: null,
        byteLength: 4,
        updatedAtMs: 9e15,
      });
      expect(second.manifest.revision).not.toBe(first.manifest.revision);
      expect(yield* checkpoints.read("sess_kept")).toEqual(Option.some(second));
      yield* checkpoints.remove("sess_kept");
      expect(yield* checkpoints.read("sess_kept")).toEqual(Option.none());
      expect(yield* names("checkpoints")).toEqual([]);
    }),
  ),
);

live(
  "a value that JSON would change is not committed, and what was committed stays",
  kept(
    Effect.gen(function* () {
      const checkpoints = yield* Checkpoints;
      const first = yield* checkpoints.commit("sess_kept", json([1]));
      for (const value of [-0, [{ deep: -0 }], NaN, new Date(0), () => 1, 1n]) {
        const refused = yield* Effect.flip(
          checkpoints.commit("sess_kept", json(value)),
        );
        expect(refused).toMatchObject({ _tag: "CheckpointNotCommitted" });
      }
      expect(yield* checkpoints.read("sess_kept")).toEqual(Option.some(first));
    }),
  ),
);

live(
  "a checkpoint in a file is copied, the one before it removed, and refused once it is not what was committed",
  kept(
    Effect.gen(function* () {
      const checkpoints = yield* Checkpoints;
      const { at, write, read, names } = yield* files;
      const fs = yield* FileSystem.FileSystem;
      yield* write("first", "written");
      yield* checkpoints.commit("sess_kept", sidecar(at("written")));
      yield* write("second", "written");
      const { manifest, payload } = yield* checkpoints.commit(
        "sess_kept",
        sidecar(at("written")),
      );
      expect(manifest).toMatchObject({ byteLength: 6, compatibility: {} });
      const file = Option.getOrElse(payload, () => "");
      expect(yield* fs.readFileString(file)).toBe("second");
      expect(yield* names("checkpoints", "sess_kept")).toHaveLength(2);
      expect(yield* checkpoints.read("sess_kept")).toEqual(
        Option.some({ manifest, payload }),
      );

      // What fails leaves what was committed, and none of itself.
      yield* fs.writeFile(at("large"), new Uint8Array());
      yield* fs.truncate(at("large"), 64 * 1024 * 1024 + 1);
      for (const [path, why] of [
        [at("large"), "checkpoint payload exceeds 67108864 bytes"],
        [at("missing"), "NotFound"],
        [at(), "not a regular file"],
      ] as const) {
        expect(
          (yield* Effect.flip(checkpoints.commit("sess_kept", sidecar(path))))
            .message,
        ).toContain(why);
      }
      expect(yield* names("checkpoints", "sess_kept")).toHaveLength(2);

      yield* fs.writeFileString(file, "secand");
      const corrupt = yield* Effect.flip(checkpoints.read("sess_kept"));
      expect(corrupt.message).toBe(
        "checkpoint is unreadable: checkpoint sidecar checksum mismatch",
      );
      expect(
        yield* Effect.flip(checkpoints.commit("sess_kept", json(1))),
      ).toEqual(corrupt);
      yield* fs.remove(file);
      expect(
        (yield* Effect.flip(checkpoints.read("sess_kept"))).message,
      ).toContain("payload is missing");

      const text = yield* read("checkpoints", "sess_kept", "manifest.json");
      yield* write(
        text.replace(/"payload-[^"]+"/u, '"../../written"'),
        "checkpoints",
        "sess_kept",
        "manifest.json",
      );
      expect(
        (yield* Effect.flip(checkpoints.read("sess_kept"))).message,
      ).toContain("must be a filename");
    }),
  ),
);

live(
  "a checkpoint from before manifests is read until the next is committed, and never in place of one that cannot be",
  kept(
    Effect.gen(function* () {
      const checkpoints = yield* Checkpoints;
      const { write, exists } = yield* files;
      const legacy = {
        revision: "ckpt_old",
        updatedAtMs: 7,
        value: { answer: 41 },
      };
      const writeLegacy = (value: Schema.Json) =>
        write(JSON.stringify(value), "checkpoints", "sess_old.json");
      yield* writeLegacy(legacy);
      const read = Option.getOrThrow(yield* checkpoints.read("sess_old"));
      expect(read.manifest).toMatchObject({
        revision: "ckpt_old",
        runtimeId: "legacy",
        codecId: "json-v1",
        inlineJson: { answer: 41 },
      });
      for (const wrong of [
        { ...legacy, more: 1 },
        { revision: "ckpt_old", updatedAtMs: 7 },
      ]) {
        yield* writeLegacy(wrong);
        expect(
          (yield* Effect.flip(checkpoints.read("sess_old"))).message,
        ).toStartWith("checkpoint is unreadable: ");
      }
      yield* writeLegacy(legacy);
      yield* checkpoints.commit("sess_old", json(1));
      expect(yield* exists("checkpoints", "sess_old.json")).toBe(false);
      yield* writeLegacy(legacy);
      yield* write("{}", "checkpoints", "sess_old", "manifest.json");
      expect(
        (yield* Effect.flip(checkpoints.read("sess_old"))).message,
      ).toStartWith("checkpoint is unreadable: ");
    }),
  ),
);
