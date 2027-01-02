/**
 * The toolchains' images on GitHub's container registry. An image holds its toolchain's directories,
 * where they are in the work directory, and is tagged with the digest of all that says what the
 * toolchain is. A tag, once pushed, is never pushed again.
 */
import { answerOf, piped, run, runToSuccess } from "@bayma/development";
import {
  DateTime,
  Effect,
  FileSystem,
  Order,
  Path,
  type Redacted,
  Schema,
} from "effect";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";

import { provision } from "./provision.ts";
import { identityOf, type Toolchain } from "./recipe.ts";
import { BUN_TOOLCHAIN } from "./recipes/bun.ts";
import { CLANG_TOOLCHAIN } from "./recipes/clang.ts";
import { DOTNET_TOOLCHAIN } from "./recipes/dotnet.ts";
import { GO_TOOLCHAIN } from "./recipes/go.ts";
import { LEAN_TOOLCHAIN } from "./recipes/lean.ts";
import { PYTHON_TOOLCHAIN } from "./recipes/python.ts";
import { RUST_TOOLCHAIN } from "./recipes/rust.ts";
import { TOOLBELT_TOOLCHAIN } from "./recipes/toolbelt.ts";
import { isProvisioned, NotProvisioned, Workshop } from "./workshop.ts";

const OWNER = "eaucoin";
const PACKAGE = "bayma-toolchains";
/** What has GitHub show an image's package with the repository whose workflows push it. */
const LABEL = `LABEL org.opencontainers.image.source=https://github.com/${OWNER}/bayma`;
/** How many versions of each toolchain's image the registry keeps. */
const KEPT = 5;

/** Every toolchain, the toolbelt, which is built with the others, last. */
export const TOOLCHAINS: ReadonlyArray<Toolchain> = [
  BUN_TOOLCHAIN,
  PYTHON_TOOLCHAIN,
  DOTNET_TOOLCHAIN,
  RUST_TOOLCHAIN,
  CLANG_TOOLCHAIN,
  LEAN_TOOLCHAIN,
  GO_TOOLCHAIN,
  TOOLBELT_TOOLCHAIN,
];

/** The image `toolchain` is kept as. */
export const imageOf = (toolchain: Toolchain) =>
  Effect.map(
    identityOf(toolchain),
    (identity) => `ghcr.io/${OWNER}/${PACKAGE}/${toolchain.name}:${identity}`,
  );

/** Whether the registry has `image`, and what it said. */
const lookUp = (image: string) =>
  Effect.map(run(["docker", "manifest", "inspect", image]), (ran) => ({
    isKept: ran.code === 0,
    said: ran.err.trim(),
  }));

/** Every toolchain with its image, and whether the registry has it, or else what it said. */
const lookedUp = Effect.forEach(
  TOOLCHAINS,
  Effect.fnUntraced(function* (toolchain) {
    const image = yield* imageOf(toolchain);
    return { toolchain, image, ...(yield* lookUp(image)) };
  }),
  { concurrency: "unbounded" },
);

const kept = ({ directory, alongside }: Toolchain) => [directory, ...alongside];

/** Has the work directory hold `toolchain` as `image` does, modes and links as they are there. */
const restore = Effect.fnUntraced(function* (
  toolchain: Toolchain,
  image: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { work } = yield* Workshop;
  yield* runToSuccess(["docker", "pull", "--quiet", image]);
  // An image of files alone runs nothing, but a container is what files are copied out of.
  const container = yield* Effect.acquireRelease(
    answerOf(["docker", "create", image, "none"]),
    (id) =>
      // The files are in the work directory then, and the image only takes disk.
      Effect.ignore(
        Effect.andThen(
          run(["docker", "rm", id]),
          run(["docker", "image", "rm", image]),
        ),
      ),
  );
  for (const directory of kept(toolchain)) {
    const at = path.join(work, directory);
    yield* fs.remove(at, { recursive: true, force: true });
    yield* fs.makeDirectory(path.dirname(at), { recursive: true });
    yield* runToSuccess(
      piped(
        ["docker", "cp", `${container}:/${directory}`, "-"],
        [
          "tar",
          "--extract",
          "--same-permissions",
          `--directory=${path.dirname(at)}`,
        ],
      ),
    );
  }
  const directory = path.join(work, toolchain.directory);
  if (!(yield* isProvisioned(directory, yield* identityOf(toolchain)))) {
    yield* new NotProvisioned({
      reason: `${image} holds a ${toolchain.name} made of something else`,
    });
  }
}, Effect.scoped);

/** Pushes what the work directory holds of `toolchain` as `image`, a layer of it alone. */
const publish = Effect.fnUntraced(function* (
  toolchain: Toolchain,
  image: string,
) {
  const { work } = yield* Workshop;
  yield* runToSuccess(
    piped(
      ["tar", "--create", `--directory=${work}`, ...kept(toolchain)],
      ["docker", "import", "--change", LABEL, "-", image],
    ),
  );
  yield* runToSuccess(["docker", "push", "--quiet", image]).pipe(
    Effect.ensuring(Effect.ignore(run(["docker", "image", "rm", image]))),
  );
});

/** A version of a package, as GitHub's API has it. */
export const PackageVersion = Schema.Struct({
  id: Schema.Number,
  created_at: Schema.DateTimeUtcFromString,
});
export type PackageVersion = typeof PackageVersion.Type;

const newestFirst = Order.flip(
  Order.mapInput(
    DateTime.Order,
    ({ created_at }: PackageVersion) => created_at,
  ),
);

/** Those of `versions` beyond the newest `most`, which need not be kept. */
export const staleOf = (
  versions: ReadonlyArray<PackageVersion>,
  most: number,
): ReadonlyArray<PackageVersion> => versions.toSorted(newestFirst).slice(most);

/** Deletes all but the newest versions of `toolchain`'s image: how many. */
const prune = Effect.fnUntraced(function* (
  { name }: Toolchain,
  token: Redacted.Redacted,
) {
  const github = (yield* HttpClient.HttpClient).pipe(
    HttpClient.mapRequest((request) =>
      request.pipe(
        HttpClientRequest.prependUrl(
          `https://api.github.com/users/${OWNER}/packages/container/${encodeURIComponent(`${PACKAGE}/${name}`)}`,
        ),
        HttpClientRequest.bearerToken(token),
        HttpClientRequest.accept("application/vnd.github+json"),
      ),
    ),
    HttpClient.filterStatusOk,
  );
  const versions = yield* github
    .get("/versions?per_page=100")
    .pipe(
      Effect.flatMap(
        HttpClientResponse.schemaBodyJson(Schema.Array(PackageVersion)),
      ),
    );
  const stale = staleOf(versions, KEPT);
  yield* Effect.forEach(stale, ({ id }) => github.del(`/versions/${id}`));
  return stale.length;
});

/**
 * Has the work directory hold every toolchain, each from its image, and as provisioning leaves them.
 * Fails, making nothing, where an image is missing. Each image, by its toolchain's name.
 */
export const pullToolchains = Effect.gen(function* () {
  const all = yield* lookedUp;
  const missing = all.flatMap(({ isKept, image, said }) =>
    isKept ? [] : [`${image} (${said})`],
  );
  if (missing.length > 0) {
    yield* new NotProvisioned({
      reason: `there is no image of ${missing.join(", ")}; the ci workflow's toolchains job pushes them, so run it on this commit first`,
    });
  }
  yield* Effect.forEach(
    all,
    ({ toolchain, image }) => restore(toolchain, image),
    { concurrency: "unbounded" },
  );
  yield* provision;
  return all.map(({ toolchain, image }) => [toolchain.name, image] as const);
});

/**
 * Pushes an image of each toolchain the registry has none of, made with those it has, and prunes
 * that image's older versions, which `token` is for. What became of each, by its name.
 */
export const ensureToolchains = Effect.fnUntraced(function* (
  token: Redacted.Redacted,
) {
  const all = yield* lookedUp;
  if (all.every(({ isKept }) => isKept)) {
    return all.map(
      ({ toolchain, image }) => [toolchain.name, `${image} is kept`] as const,
    );
  }
  yield* Effect.forEach(
    all.filter(({ isKept }) => isKept),
    ({ toolchain, image }) => restore(toolchain, image),
    { concurrency: "unbounded" },
  );
  yield* provision;
  return yield* Effect.forEach(
    all,
    Effect.fnUntraced(function* ({ toolchain, image, isKept }) {
      // Another run may have pushed it since, and a tag is pushed once.
      if (isKept || (yield* lookUp(image)).isKept) {
        return [toolchain.name, `${image} is kept`] as const;
      }
      yield* publish(toolchain, image);
      const pruned = yield* prune(toolchain, token);
      return [
        toolchain.name,
        `pushed ${image}, and pruned ${pruned} older versions`,
      ] as const;
    }),
    { concurrency: "unbounded" },
  );
});
