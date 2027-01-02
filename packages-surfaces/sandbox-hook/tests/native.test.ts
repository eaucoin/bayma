/** The image's own hook, a program of C, beside the command it stands for: both do the same, in the same words. */
import { expect, slow } from "@bayma/testing";
import { ConfigProvider, Effect, FileSystem, Path, Stream } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { TestConsole } from "effect/testing";

import { hookSocket, sandboxHook } from "../src/index.ts";

const MODE = "GVISOR_SAVE_RESTORE_AUTO_EXEC_MODE";
const REASON = "BAYMA_SANDBOX_STOP_REASON";

interface Case {
  readonly args: ReadonlyArray<string>;
  readonly env?: Readonly<Record<string, string>>;
  /** What the server answers, where it is not that it did as it was asked. */
  readonly answers?: string;
}

const saving = (named: string): Case => ({
  args: ["save", "--state-dir", named],
});

/** What a hook did: what it had the server hear, what it said, and how it ended. */
interface Did {
  readonly heard: ReadonlyArray<string>;
  readonly code: number;
  readonly out: string;
  readonly err: string;
}

/** A program's run to its end, with nothing but `env`. */
const run = Effect.fnUntraced(function* (
  file: string,
  args: ReadonlyArray<string>,
  env: Readonly<Record<string, string>>,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const child = yield* spawner.spawn(
    ChildProcess.make(file, args, { extendEnv: false, env }),
  );
  const [out, err, code] = yield* Effect.all(
    [
      Stream.mkString(Stream.decodeText(child.stdout)),
      Stream.mkString(Stream.decodeText(child.stderr)),
      child.exitCode,
    ],
    { concurrency: 3 },
  );
  return { code, out, err };
}, Effect.scoped);

/** The program, built as the image builds it. */
const built = Effect.gen(function* () {
  const files = yield* FileSystem.FileSystem;
  const paths = yield* Path.Path;
  const program = paths.join(yield* files.makeTempDirectoryScoped(), "hook");
  const source = yield* paths.fromFileUrl(
    new URL("../native/sandbox-hook.c", import.meta.url),
  );
  const compiled = yield* run(
    "/usr/bin/env",
    ["cc", "-O2", "-Wall", "-Wextra", "-Werror", "-o", program, source],
    { PATH: "/usr/local/bin:/usr/bin:/bin" },
  );
  expect({ ...compiled }).toMatchObject({ out: "", err: "" });
  return program;
});

/** A server on the hook's socket of `stateDir`: what it has heard, and how it answers. */
const listening = Effect.fnUntraced(function* (stateDir: string) {
  const files = yield* FileSystem.FileSystem;
  const server = { heard: Array<string>(), answers: "ok\n" };
  const unix = yield* hookSocket(yield* files.realPath(stateDir));
  yield* Effect.acquireRelease(
    Effect.sync(() =>
      Bun.listen({
        unix,
        socket: {
          // A request is a line, short enough to come whole.
          data: (socket, bytes) => {
            server.heard.push(new TextDecoder().decode(bytes));
            socket.end(server.answers);
          },
        },
      }),
    ),
    (listener) =>
      Effect.sync(() => {
        listener.stop(true);
      }),
  );
  return server;
});

/** What the command does, run in this process as in one of its own. */
const commanded = ({ args, env = {} }: Case) =>
  sandboxHook(args).pipe(
    Effect.andThen(TestConsole.logLines),
    Effect.map((lines) => ({
      code: 0,
      out: lines.map((line) => `${String(line)}\n`).join(""),
      err: "",
    })),
    Effect.catch(({ message }) =>
      Effect.succeed({ code: 1, out: "", err: `${message}\n` }),
    ),
    Effect.provide([
      TestConsole.layer,
      ConfigProvider.layer(ConfigProvider.fromEnv({ env })),
    ]),
  );

/** What both hooks do in each of `cases`, which is the same. */
const agreed = Effect.fnUntraced(function* (
  program: string,
  server: { readonly heard: Array<string>; answers: string },
  cases: ReadonlyArray<Case>,
) {
  return yield* Effect.forEach(
    cases,
    Effect.fnUntraced(function* (each) {
      server.answers = each.answers ?? "ok\n";
      const own = yield* commanded(each);
      const heardOfOwn = server.heard.splice(0);
      const ended = yield* run(program, each.args, each.env ?? {});
      const did: Did = { ...ended, heard: server.heard.splice(0) };
      expect({ each, did }).toEqual({
        each,
        did: { ...own, heard: heardOfOwn },
      });
      return did;
    }),
  );
});

slow(
  "the image's hook asks what the command does, prints what is answered, and refuses what it refuses",
  "a program is built",
  Effect.gen(function* () {
    const files = yield* FileSystem.FileSystem;
    const program = yield* built;
    const stateDir = yield* files.makeTempDirectoryScoped();
    const server = yield* listening(stateDir);
    const of = ["--state-dir", stateDir];
    const reason = "it ran out of its memory (4Gi)";
    const longest = "é".repeat(128);

    const asked = yield* agreed(program, server, [
      ...["save", "restore", "resume", "stop"].flatMap((mode) => [
        { args: of, env: { [MODE]: mode } },
        { args: [mode, ...of], env: { [MODE]: "stop", [REASON]: reason } },
        { args: [mode, ...of, "--leave-running"] },
      ]),
      { args: ["--leave-running", "restore", ...of], env: { [REASON]: "" } },
      { args: ["restore", ...of], env: { [REASON]: longest } },
    ]);
    expect(asked.map(({ code }) => code)).toEqual(asked.map(() => 0));
    expect(asked.map(({ heard }) => heard.join("")).join(""))
      .toMatchInlineSnapshot(`
      "save
      save
      save leave-running
      restore
      restore it ran out of its memory (4Gi)
      restore
      resume
      resume
      resume
      stop
      stop
      stop
      restore
      restore éééééééééééééééééééééééééééééééééééééééééééééééééééééééééééééééééééééééééééééééééééééééééééééééééééééééééééééééééééééééééééééééé
      "
    `);

    const caught = JSON.stringify(
      Array.from({ length: 2000 }, (_, index) => `exec_${index}`),
    );
    const [told, toldNothing, ...failed] = yield* agreed(program, server, [
      { args: ["save", ...of], answers: `ok ${caught}\n` },
      { args: ["save", ...of], answers: "ok \n" },
      ...["storage is gone\n", "ok", "okay\n", "ok x"].map((answers) => ({
        args: ["save", ...of],
        answers,
      })),
    ]);
    expect([told?.out, toldNothing?.out]).toEqual([`${caught}\n`, "\n"]);
    expect(failed.map(({ code }) => code)).toEqual(failed.map(() => 1));

    const refused = yield* agreed(program, server, [
      { args: [...of, "--leave-running", "--leave-running"] },
      { args: ["save", ...of, ...of] },
      { args: ["save", "--state", stateDir] },
      { args: ["save", "--state-dir"] },
      { args: ["save", "--state-dir", "--other"] },
      { args: ["--state-dir", "--state-dir"] },
      { args: ["save"] },
      { args: [] },
      { args: of },
      { args: of, env: { [MODE]: "checkpoint" } },
      { args: ["Save", ...of] },
      ...["a\nb", "a\rb", `${longest}.`].map((said) => ({
        args: ["restore", ...of],
        env: { [REASON]: said },
      })),
    ]);
    expect(refused.map(({ code, heard }) => [code, heard])).toEqual(
      refused.map(() => [1, []]),
    );
  }),
);

slow(
  "it finds its server where the command does, and says why it does not",
  "a program is built",
  Effect.gen(function* () {
    const files = yield* FileSystem.FileSystem;
    const paths = yield* Path.Path;
    const program = yield* built;
    const root = yield* files.realPath(yield* files.makeTempDirectoryScoped());
    const at = (...names: ReadonlyArray<string>) => paths.join(root, ...names);
    yield* Effect.forEach(
      ["server", "empty", "plain", "closed", "links"],
      (name) => files.makeDirectory(at(name)),
    );
    const server = yield* listening(at("server"));
    yield* files.writeFileString(at("file"), "");
    yield* files.writeFileString(at("plain", "sandbox-hook.sock"), "");
    for (const [to, from] of [
      [at("server"), at("links", "a")],
      ["a", at("links", "b")],
      ["nowhere", at("links", "dangling")],
      ["itself", at("links", "itself")],
      [at("links", "there"), at("links", "back")],
      [at("links", "back"), at("links", "there")],
    ] as const) {
      yield* files.symlink(to, from);
    }

    const found = yield* agreed(program, server, [
      saving(`${at("links", "b")}/.`),
      saving(`${at("empty")}/../server/`),
    ]);
    expect(found.map(({ heard }) => heard)).toEqual([["save\n"], ["save\n"]]);

    yield* files.chmod(at("closed"), 0o000);
    const unfound = yield* agreed(program, server, [
      // From the working directory, and the working directory itself.
      saving("nothing/here"),
      saving(""),
      saving(at("missing", "deeper")),
      saving(at("empty")),
      saving(at("file")),
      saving(at("plain")),
      saving(at("links", "dangling")),
      saving(at("links", "itself", "deeper")),
      saving(at("links", "back", "inside")),
      saving(at("closed", "inside")),
    ]).pipe(Effect.ensuring(Effect.ignore(files.chmod(at("closed"), 0o700))));
    expect(unfound.map(({ code }) => code)).toEqual(unfound.map(() => 1));

    // Paths a Unix socket cannot be at, and the longest that it can.
    for (const length of [106, 107, 120]) {
      const named = at("d").padEnd(length - "/sandbox-hook.sock".length, "d");
      yield* files.makeDirectory(named);
      yield* agreed(program, server, [saving(named)]);
    }
  }),
);
