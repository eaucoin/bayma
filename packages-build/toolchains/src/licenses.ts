/**
 * The licence text of every crate linked into the Rust host, which ships with it: a legal artefact
 * of the release, and not build ceremony.
 */
import { answerOf } from "@bayma/development";
import { Array as Arr, Effect, FileSystem, Path, Schema } from "effect";

import { filesIn, NotProvisioned } from "./workshop.ts";

/** For each family of licences, a crate that carries its canonical text, and the file that has it. */
const CANONICAL: Readonly<Record<string, readonly [string, string]>> = {
  "0BSD": ["adler2", "LICENSE-0BSD"],
  "Apache-2.0": ["evcxr", "LICENSE"],
  "Apache-2.0 WITH LLVM-exception": [
    "wasi",
    "LICENSE-Apache-2.0_WITH_LLVM-exception",
  ],
  "BSL-1.0": ["ryu", "LICENSE-BOOST"],
  "CC0-1.0": ["notify", "LICENSE-CC0"],
  ISC: ["inotify", "LICENSE"],
  MIT: ["anyhow", "LICENSE-MIT"],
  "MPL-2.0": ["option-ext", "LICENSE.txt"],
  Unicode: ["icu_locale_core", "LICENSE"],
  Unlicense: ["aho-corasick", "UNLICENSE"],
  Zlib: ["foldhash", "LICENSE"],
};

const LICENSE_FILE =
  /^(?:license|copying|unlicense|notices?|copyright)(?:[._-].*)?$/iu;

const Crate = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  version: Schema.String,
  license: Schema.NullOr(Schema.String),
  authors: Schema.Array(Schema.String),
  repository: Schema.NullOr(Schema.String),
  manifest_path: Schema.String,
});
type Crate = typeof Crate.Type;
const Metadata = Schema.fromJsonString(
  Schema.Struct({
    packages: Schema.Array(Crate),
    resolve: Schema.Struct({
      nodes: Schema.Array(
        Schema.Struct({
          id: Schema.String,
          deps: Schema.Array(Schema.Struct({ pkg: Schema.String })),
        }),
      ),
    }),
  }),
);

/** All that `host` is linked of, as `metadata` has it, by name and version. */
const linkedInto = (
  host: string,
  { packages, resolve }: typeof Metadata.Type,
): ReadonlyArray<Crate> => {
  const needed = new Map(
    resolve.nodes.map(({ id, deps }) => [id, deps.map(({ pkg }) => pkg)]),
  );
  const root = packages.find(({ name }) => name === host);
  const found = new Set(root === undefined ? [] : needed.get(root.id));
  // What is added while the set is read is read too.
  for (const id of found) {
    for (const each of needed.get(id) ?? []) {
      found.add(each);
    }
  }
  return packages
    .filter(({ id }) => found.has(id))
    .toSorted((one, other) =>
      `${one.name}@${one.version}`.localeCompare(
        `${other.name}@${other.version}`,
      ),
    );
};

/** Writes what `host`, a crate of the workspace `native`, is linked of, and its licences, to `into`. */
export const writeLicenses = Effect.fnUntraced(function* ({
  into,
  native,
  host,
  toolchain,
}: {
  readonly into: string;
  readonly native: string;
  readonly host: string;
  /** The toolchain it is built with, whose cargo finds its own rustc, never the machine's. */
  readonly toolchain: string;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const metadata = yield* answerOf(
    [
      path.join(toolchain, "bin", "cargo"),
      "metadata",
      "--format-version",
      "1",
      "--locked",
      "--manifest-path",
      path.join(native, "Cargo.toml"),
    ],
    { cwd: native, env: { RUSTC: path.join(toolchain, "bin", "rustc") } },
  );
  const crates = linkedInto(
    host,
    yield* Schema.decodeEffect(Metadata)(metadata),
  );
  if (crates.length === 0) {
    yield* new NotProvisioned({ reason: `${host} is linked of no crate` });
  }
  const inventory = yield* Effect.forEach(
    crates,
    Effect.fnUntraced(function* (crate) {
      const { name, version, license, authors, repository } = crate;
      const isKnown =
        license !== null &&
        Object.keys(CANONICAL).some((family) =>
          license.toLowerCase().includes(family.toLowerCase()),
        );
      if (!isKnown) {
        return yield* new NotProvisioned({
          reason: `no text is known of ${name}@${version}'s licence, ${license}`,
        });
      }
      const root = path.dirname(crate.manifest_path);
      const files = (yield* filesIn(root)).filter((file) =>
        LICENSE_FILE.test(path.basename(file)),
      );
      const licenseFiles = files.map((file) => path.relative(root, file));
      yield* Effect.forEach(Arr.zip(files, licenseFiles), ([file, named]) => {
        const copy = path.join(into, "crates", `${name}-${version}`, named);
        return Effect.andThen(
          fs.makeDirectory(path.dirname(copy), { recursive: true }),
          fs.copyFile(file, copy),
        );
      });
      return {
        name,
        version,
        license,
        authors,
        ...(repository !== null && { repository }),
        licenseFiles,
      };
    }),
  );
  const common = path.join(into, "common");
  yield* fs.makeDirectory(common, { recursive: true });
  for (const [family, [name, file]] of Object.entries(CANONICAL)) {
    const crate = crates.findLast((each) => each.name === name);
    if (crate === undefined) {
      return yield* new NotProvisioned({
        reason: `${name}, which carries the text of ${family}, is not linked into ${host}`,
      });
    }
    yield* fs.copyFile(
      path.join(path.dirname(crate.manifest_path), file),
      path.join(common, `${family}.txt`),
    );
  }
  yield* fs.writeFileString(
    path.join(into, "README.txt"),
    [
      `This directory records the complete Cargo dependency inventory linked into ${host}.`,
      "inventory.json preserves each crate's name, version, SPDX expression, authors, repository, and notice filenames.",
      "crates/ carries every license, copying, notice, copyright, or unlicense file present in the crate as cargo fetched it.",
      "common/ supplies canonical texts for every license family in the inventory, including crates whose archive inherited a workspace license and shipped no license file.",
      "",
    ].join("\n"),
  );
  return yield* fs.writeFileString(
    path.join(into, "inventory.json"),
    `${JSON.stringify({ crates: inventory }, null, 2)}\n`,
  );
});
