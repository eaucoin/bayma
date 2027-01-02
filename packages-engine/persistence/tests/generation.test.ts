/** The count of a state directory's changes, whose it is, and what removes what was written. */
import { expect, live } from "@bayma/testing";
import { Effect, FileSystem, Layer, type Path } from "effect";

import {
  Disk,
  DiskFailed,
  Generation,
  layer,
  removeTree,
  StateDirectory,
  StateDirectoryInUse,
} from "../src/index.ts";
import { another, files, kept, parsed, telling } from "./support.ts";

live(
  "a move is on the disk once it is made, in a small file of its own, written in place",
  kept(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const generation = yield* Generation;
      const { at, read } = yield* files;
      yield* generation.startAfresh;
      const { ino } = yield* fs.stat(at("generation.json"));
      yield* generation.move;
      yield* generation.move;
      expect(yield* generation.current).toBe(2);
      expect(yield* generation.onDisk).toBe(2);
      const text = yield* read("generation.json");
      expect(text).toHaveLength(128);
      expect(yield* parsed(text)).toEqual({ schemaVersion: 1, generation: 2 });
      expect((yield* fs.stat(at("generation.json"))).ino).toEqual(ino);
      yield* generation.writeLastSave({
        generation: 2,
        running: [{ sessionId: "sess_1", execId: "exec_1" }],
      });
      expect(yield* parsed(yield* read("last-save.json"))).toEqual({
        schemaVersion: 1,
        generation: 2,
        running: [{ sessionId: "sess_1", execId: "exec_1" }],
      });
    }),
  ),
);

/** A disk that does as it is told, but for what fails. */
const failing = (fails: Partial<Disk["Service"]>) =>
  Layer.succeed(
    Disk,
    Disk.of({
      write: () => Effect.void,
      syncFile: () => Effect.void,
      syncDirectory: () => Effect.void,
      ...fails,
    }),
  );

live(
  "a move that cannot reach the disk fails, and leaves the generation where it was",
  kept(
    Effect.gen(function* () {
      yield* Effect.flatMap(Generation, ({ startAfresh }) => startAfresh);
      const broken = yield* another(
        failing({
          write: () =>
            new DiskFailed({ code: "EIO", reason: "EIO: i/o error" }),
        }),
      );
      yield* Effect.gen(function* () {
        const generation = yield* Generation;
        expect((yield* Effect.flip(generation.move)).message).toBe(
          "the state generation could not be moved on: EIO: i/o error",
        );
        expect(yield* generation.current).toBe(0);
      }).pipe(Effect.provide(broken, { local: true }));
    }),
  ),
);

live(
  "a filesystem that cannot sync a directory says EINVAL, which alone is borne",
  kept(
    Effect.gen(function* () {
      for (const code of ["EINVAL", "EIO"]) {
        const stores = yield* another(
          failing({
            syncDirectory: () => new DiskFailed({ code, reason: code }),
          }),
        );
        const started = yield* Effect.flatMap(
          Generation,
          ({ startAfresh }) => startAfresh,
        ).pipe(Effect.provide(stores, { local: true }), Effect.isSuccess);
        expect(started).toBe(code === "EINVAL");
      }
    }),
  ),
);

live(
  "a generation another server moved on is stale, for every move from the first that finds it",
  kept(
    Effect.gen(function* () {
      const mine = yield* Generation;
      const { write } = yield* files;
      yield* mine.startAfresh;
      yield* mine.move;
      const moved = (generation: number) =>
        write(
          JSON.stringify({ schemaVersion: 1, generation }),
          "generation.json",
        );
      yield* moved(2);
      const why =
        "the state generation is stale: the state directory's generation is 2 on the disk, where this server last wrote 1";
      expect((yield* Effect.flip(mine.assertCurrent)).message).toBe(why);
      yield* moved(1);
      expect((yield* Effect.flip(mine.move)).message).toBe(why);
      expect(yield* mine.onDisk).toBe(1);
    }),
  ),
);

live(
  "a file that holds no generation is refused, and a fresh start writes it anew, past any a save caught",
  Effect.suspend(() => {
    const told: Array<string> = [];
    return kept(
      Effect.gen(function* () {
        const generation = yield* Generation;
        const { write, read } = yield* files;
        for (const text of [
          '{"schemaVersion":2,"generation":1}',
          "{".repeat(200),
          '{"schemaVersion":1,"generation":-1}',
        ]) {
          yield* write(text, "generation.json");
          expect((yield* Effect.flip(generation.onDisk)).message).toContain(
            "holds no state generation of schema 1",
          );
          expect((yield* Effect.flip(generation.move)).message).toStartWith(
            "the state generation could not be read: ",
          );
          yield* generation.startAfresh;
          const fresh = yield* generation.current;
          expect(fresh).toBeGreaterThanOrEqual(2 ** 52);
          expect(yield* read("generation.json")).toHaveLength(128);
          yield* generation.move;
          expect(yield* generation.onDisk).toBe(fresh + 1);
          expect(told).toHaveLength(1);
          expect(told.pop()).toContain(
            `it is written anew at generation ${fresh}, which no save caught`,
          );
        }
      }),
    ).pipe(Effect.provide(telling(told)));
  }),
);

live(
  "one server at a time has a state directory, which no one else may read, and keeps no file there but its lock",
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const requested = `${yield* fs.makeTempDirectoryScoped()}/state`;
    const take = <A, E>(
      use: Effect.Effect<
        A,
        E,
        FileSystem.FileSystem | Path.Path | StateDirectory
      >,
    ) => Effect.provide(use, layer(requested), { local: true });
    yield* take(
      Effect.gen(function* () {
        const { directory } = yield* StateDirectory;
        expect((yield* fs.stat(directory)).mode & 0o777).toBe(0o700);
        expect(
          (yield* fs.readDirectory(directory)).filter((name) =>
            name.includes("lease"),
          ),
        ).toEqual([".bayma-state-lease.sqlite"]);
        expect(yield* Effect.flip(take(Effect.void))).toEqual(
          new StateDirectoryInUse({ directory }),
        );
      }),
    );
    yield* take(Effect.void);
  }),
);

live(
  "a tree shaped as Go's module cache, its directories read-only, is removed whole, and no link of it followed",
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const root = yield* fs.makeTempDirectoryScoped();
    const other = `${root}/other`;
    yield* fs.makeDirectory(other, { mode: 0o555 });
    yield* fs.makeDirectory(`${root}/tree/module/inner`, { recursive: true });
    yield* fs.writeFileString(`${root}/tree/module/inner/file`, "");
    yield* fs.symlink(other, `${root}/tree/module/link`);
    for (const name of ["tree/module/inner", "tree/module", "tree"]) {
      yield* fs.chmod(`${root}/${name}`, 0o555);
    }
    yield* removeTree(`${root}/tree`);
    yield* removeTree(`${root}/never-there`);
    expect(yield* fs.readDirectory(root)).toEqual(["other"]);
    expect((yield* fs.stat(other)).mode & 0o777).toBe(0o555);
  }),
);
