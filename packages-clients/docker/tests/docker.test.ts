import { expect, live, test } from "@bayma/testing";
import { Effect, FileSystem, Option, Path, Result, Stream } from "effect";

import { Docker, type Frame, framesOf, layer, socketOf } from "../src/index.ts";
import {
  fakeDocker,
  type FakeDockerOptions,
  frame,
} from "@bayma/docker/testing";

const PINNED = "ghcr.io/eaucoin/bayma@sha256:1234";
const IMAGE = { Id: "sha256:image", RepoTags: null, RepoDigests: [PINNED] };
const SPEC = {
  Image: PINNED,
  Cmd: ["mcp-stdio"],
  User: "1000:1000",
  Env: [],
  WorkingDir: "/",
  AttachStdin: true,
  AttachStdout: true,
  AttachStderr: true,
  OpenStdin: true,
  StdinOnce: true,
  Tty: false,
  HostConfig: {
    AutoRemove: true,
    Binds: [],
    CapAdd: [],
    SecurityOpt: [],
    NetworkMode: "host",
  },
};

/** An engine to ask, and the client of it. */
const engine = Effect.fnUntraced(function* (options?: FakeDockerOptions) {
  const fake = yield* fakeDocker(options);
  const docker = yield* Effect.provide(Docker, layer(fake.socketPath));
  return { fake, docker };
});
/** Why the engine at `socketPath` cannot be reached. */
const why = (socketPath: string) =>
  Docker.pipe(
    Effect.flatMap(({ version }) => Effect.flip(version)),
    Effect.map(({ message }) => message),
    Effect.provide(layer(socketPath)),
  );
const text = (data: Uint8Array): string => new TextDecoder().decode(data);

test(
  "Docker is reached over the socket DOCKER_HOST names, or its own",
  Effect.sync(() => {
    expect(
      [undefined, "", "unix:///run/user/1000/docker.sock"].map((host) =>
        Result.getOrThrow(socketOf(host)),
      ),
    ).toEqual([
      "/var/run/docker.sock",
      "/var/run/docker.sock",
      "/run/user/1000/docker.sock",
    ]);
    expect(
      Result.getOrThrow(Result.flip(socketOf("tcp://10.0.0.1:2376"))).message,
    ).toBe(
      "DOCKER_HOST is tcp://10.0.0.1:2376, but bayma reaches Docker only over a Unix socket: set it to unix://PATH, or unset it for /var/run/docker.sock",
    );
  }),
);

live(
  "an engine that cannot be reached says why, and what to do",
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* fs.makeTempDirectoryScoped();
    const missing = path.join(directory, "missing.sock");
    expect(yield* why(missing)).toStartWith(
      `No Docker Engine runs here (${missing} is missing): install one, `,
    );
    // A file that is no socket refuses, as the socket a stopped Docker leaves does.
    const stale = path.join(directory, "stale.sock");
    yield* fs.writeFileString(stale, "");
    expect(yield* why(stale)).toBe(
      `Nothing answers on ${stale}: start Docker, with sudo systemctl start docker`,
    );
    const { socketPath } = yield* fakeDocker();
    yield* fs.chmod(socketPath, 0o000);
    expect(yield* why(socketPath)).toBe(
      `A Docker Engine runs here, but only root and the docker group may use ${socketPath}: add yourself, with sudo usermod -aG docker $USER, and sign in again`,
    );
  }),
);

live(
  "what Docker answers is read, and what it refuses says why",
  Effect.gen(function* () {
    const { fake, docker } = yield* engine({ images: { [PINNED]: IMAGE } });
    expect((yield* docker.version).Version).toBe("29.0.0");
    expect(
      Option.map(yield* docker.inspectImage(PINNED), ({ Id }) => Id),
    ).toEqual(Option.some("sha256:image"));
    expect(yield* docker.inspectImage("bayma:0.0.0")).toEqual(Option.none());
    expect((yield* docker.images).map((each) => each.RepoDigests)).toEqual([
      [PINNED],
    ]);
    expect(fake.asked.map((each) => each.path)).toEqual([
      "/version",
      `/images/${PINNED}/json`,
      "/images/bayma:0.0.0/json",
      "/images/json",
    ]);
    expect((yield* Effect.flip(docker.start("nothing"))).message).toBe(
      "Docker answered 404 to POST /containers/nothing/start: No such container",
    );
  }),
);

live(
  "what is not as Docker says it answers is a failure of Docker's",
  Effect.gen(function* () {
    const { docker } = yield* engine({ pull: ["nonsense"] });
    expect(
      (yield* Effect.flip(Stream.runDrain(docker.pull("bayma", "1")))).message,
    ).toStartWith("Docker failed POST /images/create: Expected");
  }),
);

const PROGRESS = [
  { status: "Pulling from eaucoin/bayma", id: "sha256:1234" },
  {
    status: "Downloading",
    id: "a",
    progressDetail: { current: 5, total: 10 },
  },
  { status: "Pull complete", id: "a" },
];

live(
  "a pull reports its progress, and fails with the error it ends with",
  Effect.gen(function* () {
    const pulled = yield* engine({
      pull: PROGRESS.map((line) => JSON.stringify(line)),
    });
    expect(
      yield* Stream.runCollect(pulled.docker.pull("ghcr.io/b", "sha256:1")),
    ).toEqual(PROGRESS);
    expect(pulled.fake.asked).toEqual([
      {
        method: "POST",
        path: "/images/create",
        query: { fromImage: "ghcr.io/b", tag: "sha256:1" },
      },
    ]);
    const failing = yield* engine({
      pull: [
        JSON.stringify(PROGRESS[0]),
        JSON.stringify({
          error: "manifest unknown",
          errorDetail: { message: "manifest unknown" },
        }),
      ],
    });
    const seen: Array<string | undefined> = [];
    const failure = yield* Effect.flip(
      Stream.runForEach(failing.docker.pull("ghcr.io/b", "sha256:1"), (event) =>
        Effect.sync(() => seen.push(event.status)),
      ),
    );
    expect(seen).toEqual(["Pulling from eaucoin/bayma"]);
    expect(failure.message).toBe(
      "Docker could not pull ghcr.io/b: manifest unknown",
    );
  }),
);

live(
  "a container is made, attached, watched and started; its stdin ends alone, and it exits and is gone",
  Effect.gen(function* () {
    const { fake, docker } = yield* engine({
      images: { [PINNED]: IMAGE },
      exitStatus: () => 3,
    });
    const id = yield* docker.create(SPEC);
    const attached = yield* docker.attach(id, true);
    const exited = yield* docker.watchExit(id);
    yield* docker.start(id);
    yield* attached.write(new TextEncoder().encode("hello\n"));
    const first = yield* attached.output.pipe(
      Stream.take(2),
      Stream.runCollect,
    );
    yield* attached.end;
    expect(yield* exited).toBe(3);
    expect(first.map(({ stream, data }) => [stream, text(data)])).toEqual([
      ["stderr", "started\n"],
      ["stdout", "hello\n"],
    ]);
    expect(yield* fake.containers).toMatchObject([
      { stdin: "hello\n", removed: true },
    ]);
    expect(fake.asked.slice(1, 3)).toEqual([
      {
        method: "POST",
        path: `/containers/${id}/attach`,
        query: { stream: "1", stdin: "1", stdout: "1", stderr: "1" },
      },
      {
        method: "POST",
        path: `/containers/${id}/wait`,
        query: { condition: "removed" },
      },
    ]);
    // What is gone already is no failure to kill, or to remove.
    yield* docker.kill("container9", "SIGTERM");
    yield* docker.remove("container9");
  }),
);

test(
  "frames are read across the chunks they come in",
  Effect.sync(() => {
    const written = [frame(1, "out"), frame(2, "err"), frame(1, "")].flatMap(
      (each) => [...each],
    );
    const frames: Array<Frame> = [];
    let pending = new Uint8Array();
    for (const [from, to] of [
      [0, 5],
      [5, 13],
      [13, written.length],
    ]) {
      const [left, read] = framesOf(
        pending,
        new Uint8Array(written.slice(from, to)),
      );
      pending = new Uint8Array(left);
      frames.push(...read);
    }
    expect(frames.map(({ stream, data }) => [stream, text(data)])).toEqual([
      ["stdout", "out"],
      ["stderr", "err"],
      ["stdout", ""],
    ]);
  }),
);
