import {
  chmodSync,
  mkdirSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { expect, live, promised } from "@bayma/testing";
import {
  digestOfFiles,
  ofThisRuntime,
  type ProcessSnapshot,
  recordRuntimeDigest,
} from "@bayma/engine";
import { withTempDir } from "../../../support/temp.ts";

live(
  "files are digested by their names, contents, links and what is executable, not by when they were made or where they are",
  promised(async () => {
    await withTempDir((dir) => {
      const tree = (name: string) => {
        const root = join(dir, name);
        mkdirSync(join(root, "lib"), { recursive: true });
        writeFileSync(join(root, "lib/a"), "a");
        writeFileSync(join(root, "run"), "run", { mode: 0o755 });
        symlinkSync("run", join(root, "link"));
        return root;
      };
      const one = tree("one");
      const digest = digestOfFiles([one]);
      const two = tree("two");
      utimesSync(join(two, "lib/a"), 0, 0);
      expect(digestOfFiles([two])).toBe(digest);
      chmodSync(join(two, "run"), 0o644);
      expect(digestOfFiles([two])).not.toBe(digest);
      const three = tree("three");
      writeFileSync(join(three, "lib/a"), "b");
      expect(digestOfFiles([three])).not.toBe(digest);
      expect(digestOfFiles([one, three])).not.toBe(digestOfFiles([three, one]));
    });
  }),
);

live(
  "a snapshot is of this bayma's runtime where the digest recorded with it is, or, with none, where its version's is known to be",
  promised(async () => {
    await withTempDir((dir) => {
      const snapshot = { baymaVersion: "0.0.1" } as ProcessSnapshot;
      const of = (saved: string, here: string | undefined, taken = snapshot) =>
        ofThisRuntime(taken, saved, "bun", here);
      recordRuntimeDigest(dir, "aa");
      expect([of(dir, "aa"), of(dir, "bb"), of(dir, undefined)]).toEqual([
        true,
        false,
        false,
      ]);
      const unrecorded = join(dir, "unrecorded");
      mkdirSync(unrecorded);
      recordRuntimeDigest(unrecorded, undefined);
      const before = { ...snapshot, baymaVersion: "0.15.19" };
      const known =
        "0ccf4ff197dc38cfa8e6d6babf08fccba290ff40cdde3de1389fec034f7977fb";
      expect([
        of(unrecorded, "aa"),
        of(unrecorded, known),
        of(unrecorded, known, before),
        of(unrecorded, "aa", before),
      ]).toEqual([false, false, true, false]);
    });
  }),
);
