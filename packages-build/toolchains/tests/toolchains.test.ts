/** What a toolchain is known by, how it is made once, and what of its images is kept. */
import { expect, live, slow, test } from "@bayma/testing";
import { DateTime, Effect, FileSystem, Layer, Path } from "effect";
import { FetchHttpClient } from "effect/http";

import {
  download,
  identityOf,
  imageOf,
  modulesOf,
  neededOf,
  provisioned,
  staleOf,
  TOOLCHAINS,
  Workshop,
} from "../src/index.ts";

/** A workshop of its own, its repository with `sources`, each file its own name. */
const workshopWith = Effect.fnUntraced(function* (
  sources: ReadonlyArray<string>,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = yield* fs.makeTempDirectoryScoped();
  const repository = path.join(directory, "repository");
  for (const source of sources) {
    const file = path.join(repository, source);
    yield* fs.makeDirectory(path.dirname(file), { recursive: true });
    yield* fs.writeFileString(file, `${source}\n`);
  }
  return { repository, work: path.join(directory, "work") };
});

/** A file of each that a toolchain is made of. */
const SOURCES = [
  "packages-build/toolchains/assets/rust-support-seed.Cargo.lock",
  "packages-runtimes/rust/native/Cargo.toml",
  "packages-runtimes/rust/native/Cargo.lock",
  "packages-runtimes/rust/native/bayma-rust-host/src/main.rs",
  "packages-runtimes/rust/native/evcxr/src/lib.rs",
  "packages-runtimes/rust/native/bayma-rust-support/src/lib.rs",
  "packages-runtimes/cpp/native/src/host.cpp",
  "packages-runtimes/lean/native/BaymaLeanBridge.lean",
  "packages-runtimes/lean/native/BaymaLeanHost.lean",
  "packages-runtimes/lean/native/lakefile.toml",
  "packages-runtimes/lean/native/lean-toolchain",
  "packages-runtimes/go/native/main.go",
  "skills/bayma-runtime-python/SKILL.md",
  "toolbelt/Cargo.lock",
  "toolbelt/toolbelt.ts",
];

slow(
  "a toolchain is another where a source of it is, and only then",
  "every toolchain is digested for every source",
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const workshop = yield* workshopWith(SOURCES);
    const identities = Effect.forEach(TOOLCHAINS, identityOf).pipe(
      Effect.provideService(Workshop, workshop),
    );
    const first = yield* identities;
    const others = Effect.fnUntraced(function* (source: string) {
      const file = path.join(workshop.repository, source);
      yield* fs.writeFileString(file, "changed");
      const now = yield* identities;
      yield* fs.writeFileString(file, `${source}\n`);
      return TOOLCHAINS.flatMap(({ name }, index) =>
        now[index] === first[index] ? [] : [name],
      );
    });
    const made = new Map<string, Array<string>>();
    for (const source of SOURCES) {
      const name = (yield* others(source)).join(", ");
      made.set(name, [...(made.get(name) ?? []), source]);
    }
    expect(yield* identities).toEqual(first);
    expect(Object.fromEntries(made)).toEqual({
      rust: SOURCES.slice(0, 6),
      clang: ["packages-runtimes/cpp/native/src/host.cpp"],
      lean: SOURCES.slice(7, 11),
      go: ["packages-runtimes/go/native/main.go"],
      toolbelt: [
        "skills/bayma-runtime-python/SKILL.md",
        "toolbelt/toolbelt.ts",
      ],
      // Cargo's seed has the crates the toolbelt is locked to.
      "rust, toolbelt": ["toolbelt/Cargo.lock"],
    });
  }),
);

live(
  "a toolchain's image is named for it, and tagged with its digest",
  Effect.gen(function* () {
    const images = yield* Effect.forEach(TOOLCHAINS, imageOf).pipe(
      Effect.provideService(Workshop, yield* workshopWith(SOURCES)),
    );
    expect(images.map((image) => image.replace(/[0-9a-f]{64}$/u, "<digest>")))
      .toMatchInlineSnapshot(`
      [
        "ghcr.io/eaucoin/bayma-toolchains/bun:<digest>",
        "ghcr.io/eaucoin/bayma-toolchains/python:<digest>",
        "ghcr.io/eaucoin/bayma-toolchains/dotnet-script:<digest>",
        "ghcr.io/eaucoin/bayma-toolchains/rust:<digest>",
        "ghcr.io/eaucoin/bayma-toolchains/clang:<digest>",
        "ghcr.io/eaucoin/bayma-toolchains/lean:<digest>",
        "ghcr.io/eaucoin/bayma-toolchains/go:<digest>",
        "ghcr.io/eaucoin/bayma-toolchains/toolbelt:<digest>",
      ]
    `);
  }),
);

live(
  "the modules that make a toolchain are those its own runs, the pins apart",
  Effect.gen(function* () {
    const path = yield* Path.Path;
    const modules = yield* Effect.forEach(
      TOOLCHAINS.filter(({ name }) => ["bun", "go", "rust"].includes(name)),
      ({ name, module }) =>
        Effect.map(modulesOf(module), (files) => [
          name,
          files.map((file) => path.basename(file)),
        ]),
    );
    expect(Object.fromEntries(modules)).toMatchInlineSnapshot(`
      {
        "bun": [
          "digest.ts",
          "download.ts",
          "recipe.ts",
          "bun.ts",
          "workshop.ts",
        ],
        "go": [
          "digest.ts",
          "download.ts",
          "recipe.ts",
          "go.ts",
          "zig.ts",
          "workshop.ts",
        ],
        "rust": [
          "digest.ts",
          "download.ts",
          "licenses.ts",
          "recipe.ts",
          "rust.ts",
          "zig.ts",
          "workshop.ts",
        ],
      }
    `);
  }),
);

/** `work` in a workshop of its own, of an empty repository. */
const inWorkshop = <A, E, R>(
  work: (directory: string) => Effect.Effect<A, E, R>,
) =>
  Effect.gen(function* () {
    const workshop = yield* workshopWith([]);
    return yield* work(workshop.work).pipe(
      Effect.provide(
        Layer.merge(Layer.succeed(Workshop, workshop), FetchHttpClient.layer),
      ),
    );
  });

live(
  "a directory is made once for what it is of, and again only once it was not made whole",
  inWorkshop(
    Effect.fnUntraced(function* (work) {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = path.join(work, "thing");
      const makes: Array<ReadonlyArray<string>> = [];
      const make = Effect.gen(function* () {
        makes.push(yield* fs.readDirectory(directory));
        yield* fs.writeFileString(path.join(directory, "part"), "");
      });
      const broken = Effect.andThen(make, Effect.fail("broken"));
      yield* Effect.flip(provisioned(directory, "first", broken));
      yield* provisioned(directory, "first", make);
      yield* provisioned(directory, "first", make);
      yield* provisioned(directory, "second", make);
      // Each began with nothing of what the one before it left.
      expect(makes).toEqual([[], [], []]);
      expect((yield* fs.readDirectory(directory)).toSorted()).toEqual([
        ".provisioned",
        "part",
      ]);
    }),
  ),
);

/** A server of `text`, which breaks the connection off for the first `breaks` that ask, and how often it was asked. */
const serverOf = Effect.fnUntraced(function* (text: string, breaks = 0) {
  const asked = { times: 0 };
  const server = yield* Effect.acquireRelease(
    Effect.sync(() =>
      Bun.serve({
        port: 0,
        hostname: "127.0.0.1",
        fetch: () => {
          asked.times += 1;
          return asked.times <= breaks
            ? new Response("", { status: 503 })
            : new Response(text);
        },
      }),
    ),
    (running) => Effect.promise(() => running.stop(true)),
  );
  return { asked, url: `http://127.0.0.1:${server.port}/` };
});

const sha256 = (text: string) => Bun.CryptoHasher.hash("sha256", text, "hex");

live(
  "an archive is downloaded once, and again where the network failed it",
  inWorkshop(
    Effect.fnUntraced(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { asked, url } = yield* serverOf("an archive", 2);
      const pin = { url, sha256: sha256("an archive") };
      const file = yield* download(pin, "it");
      expect(yield* fs.readFileString(file)).toBe("an archive");
      expect(yield* download(pin, "it")).toBe(file);
      expect(asked.times).toBe(3);
    }),
  ),
);

live(
  "what is not what was pinned is refused, and not asked for again",
  inWorkshop(
    Effect.fnUntraced(function* () {
      const { asked, url } = yield* serverOf("another");
      const other = yield* Effect.flip(
        download({ url, sha256: sha256("an archive") }, "it"),
      );
      expect(other.message).toBe(
        `it is ${sha256("another")}, and was pinned as ${sha256("an archive")}`,
      );
      const large = yield* Effect.flip(
        download({ url, sha256: sha256("an archive"), bytes: 3 }, "it"),
      );
      expect(large.message).toBe("it exceeds 3 bytes");
      expect(asked.times).toBe(2);
    }),
  ),
);

live(
  "of an SDK, dotnet-script is given what its own .NET runs with, and the newest of it",
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const sdk = yield* fs.makeTempDirectoryScoped();
    for (const directory of [
      "sdk/9.0.300",
      "sdk/10.0.401",
      "shared/Microsoft.NETCore.App/10.0.9",
      "shared/Microsoft.NETCore.App/10.0.10",
      "packs/NETStandard.Library.Ref/2.1.0",
    ]) {
      yield* fs.makeDirectory(path.join(sdk, directory), { recursive: true });
    }
    yield* fs.writeFileString(
      path.join(sdk, "dotnet-script.runtimeconfig.json"),
      JSON.stringify({
        runtimeOptions: {
          framework: { name: "Microsoft.NETCore.App", version: "10.0.0" },
        },
      }),
    );
    expect(yield* neededOf(sdk, sdk)).toEqual([
      "host",
      "sdk-manifests",
      "sdk/10.0.401",
      "shared/Microsoft.NETCore.App/10.0.10",
      "packs/NETStandard.Library.Ref/2.1.0",
    ]);
  }),
);

test(
  "the registry keeps the newest of an image's versions",
  Effect.sync(() => {
    const versions = [1, 3, 2, 4].map((day) => ({
      id: day,
      created_at: DateTime.makeUnsafe({ year: 2026, month: 10, day }),
    }));
    expect(staleOf(versions, 2).map(({ id }) => id)).toEqual([2, 1]);
    expect(staleOf(versions, 5)).toEqual([]);
  }),
);
