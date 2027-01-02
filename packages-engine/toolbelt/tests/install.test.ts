/** What installing the toolbelt leaves, whatever was there and however it ends. */
import { lockFile } from "@bayma/persistence";
import { expect, live } from "@bayma/testing";
import { Effect, Exit, Fiber, FileSystem, type Path, Scope } from "effect";
import { TestClock, TestConsole } from "effect/testing";

import { bindToolbelt, TOOLBELT_INSTALL_LOCK } from "../src/index.ts";
import { given, telling, told } from "./support.ts";

/** A test whose toolbelts are installed in a directory of its own. */
const installing = (
  name: string,
  body: Effect.Effect<
    void,
    unknown,
    FileSystem.FileSystem | Path.Path | Scope.Scope | TestConsole.TestConsole
  >,
) => {
  live(name, Effect.provide(body, [TestClock.layer(), TestConsole.layer]));
};

installing(
  "a toolbelt is copied with its version, each mode and each link as it is, and said",
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const { payload, install, target, at, version, beside } = yield* given;
    const from = yield* payload("0.3.0");
    const bin = `${from}/toolbelt/bin`;
    yield* fs.makeDirectory(bin);
    yield* fs.writeFileString(`${bin}/tool`, "#!/bin/sh\n");
    yield* fs.chmod(`${bin}/tool`, 0o755);
    yield* fs.writeFileString(`${bin}/data`, "");
    yield* fs.chmod(`${bin}/data`, 0o444);
    yield* fs.symlink("../node_modules/package", `${bin}/package`);
    yield* fs.chmod(bin, 0o555);

    expect(yield* install(from)).toBe(true);

    const mode = (path: string) =>
      Effect.map(fs.lstat(path), (info) => info.mode & 0o777);
    expect(yield* mode(at("bin", "tool"))).toBe(0o755);
    expect(yield* mode(at("bin", "data"))).toBe(0o444);
    expect(yield* mode(at("bin"))).toBe(0o555);
    expect(yield* fs.readLink(at("bin", "package"))).toBe(
      "../node_modules/package",
    );
    expect(
      yield* fs.readFileString(at("node_modules", "package", "index.js")),
    ).toBe("0.3.0");
    expect(yield* version).toBe("0.3.0\n");
    expect(yield* beside).toEqual([]);
    expect(yield* told).toEqual([
      `bayma: installing the 0.3.0 toolbelt at ${target}`,
      `bayma: installed the 0.3.0 toolbelt at ${target}`,
    ]);
    // For the test's directory to be removed.
    yield* fs.chmod(bin, 0o755);
    yield* fs.chmod(at("bin"), 0o755);
  }),
);

installing(
  "a toolbelt of this version is left as it is, where no one may write beside it too",
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const { payload, install, at, parent } = yield* given;
    const from = yield* payload("0.3.0");
    yield* install(from);
    yield* fs.writeFileString(at("marker"), "");
    yield* fs.remove(`${parent}/${TOOLBELT_INSTALL_LOCK}`);
    yield* fs.chmod(parent, 0o555);
    const before = yield* told;

    expect(yield* install(from)).toBe(false);

    yield* fs.chmod(parent, 0o755);
    expect(yield* fs.exists(at("marker"))).toBe(true);
    expect(yield* fs.readDirectory(parent)).toEqual(["toolbelt"]);
    expect(yield* told).toEqual(before);
  }),
);

installing(
  "what held the place before is replaced whole: another version, or an earlier bayma's link",
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const { payload, install, target, at, version, parent, beside } =
      yield* given;
    const earlier = yield* payload("0.10.0");
    yield* fs.makeDirectory(parent, { recursive: true });
    yield* fs.symlink(`${earlier}/toolbelt`, target);

    yield* install(yield* payload("0.2.0"));
    expect((yield* fs.lstat(target)).type).toBe("Directory");
    expect(yield* version).toBe("0.2.0\n");
    // The payload the link named is not touched.
    expect(yield* fs.exists(`${earlier}/toolbelt/node_modules`)).toBe(true);

    yield* fs.writeFileString(at("stale"), "");
    yield* install(yield* payload("0.1.0"));
    expect(yield* version).toBe("0.1.0\n");
    expect(yield* fs.exists(at("stale"))).toBe(false);
    expect(yield* beside).toEqual([]);
  }),
);

installing(
  "the installed toolbelt's Python environment runs the payload's interpreter",
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const { payload, environment, install, at } = yield* given;
    const from = yield* payload("0.3.0");
    yield* environment(from);

    yield* install(from);

    expect(yield* fs.readLink(at(".venv", "bin", "python"))).toBe(
      `${from}/python/bin/python3`,
    );
    expect(yield* fs.readFileString(at(".venv", "pyvenv.cfg"))).toBe(
      `home = ${from}/python/bin\nrelocatable = true\n`,
    );
    // The payload's own stays relative to the payload.
    expect(yield* fs.readLink(`${from}/toolbelt/.venv/bin/python`)).toBe(
      "../../../python/bin/python3",
    );
  }),
);

installing(
  "a payload's toolbelt is bound to where the payload will run, where it has an environment",
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const { payload, environment } = yield* given;
    const staged = yield* payload("0.3.1");
    yield* bindToolbelt(staged);
    yield* environment(staged);

    yield* bindToolbelt(staged, "/installed");

    expect(
      yield* fs.readFileString(`${staged}/toolbelt/.venv/pyvenv.cfg`),
    ).toBe("home = /installed/python/bin\nrelocatable = true\n");
  }),
);

installing(
  "a payload with no toolbelt installs nothing, and one that names no version is refused",
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const { root, payload, install, target } = yield* given;
    expect(yield* install(root)).toBe(false);

    const from = yield* payload("0.3.0");
    yield* fs.writeFileString(`${from}/payload.json`, "{}");
    const refused = yield* Effect.flip(install(from));
    expect(refused.message).toBe(`payload.json names no version: ${from}`);
    expect(yield* fs.exists(target)).toBe(false);
  }),
);

installing(
  "what cannot be installed says what the system said",
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const { root, payload, install } = yield* given;
    yield* fs.writeFileString(`${root}/data`, "");
    const from = yield* payload("0.3.0");
    expect((yield* Effect.flip(install(from))).message).toStartWith("EEXIST");
  }),
);

installing(
  "what an interrupted install left is removed, even where the toolbelt is current",
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const { payload, install, parent, beside } = yield* given;
    const from = yield* payload("0.3.0");
    yield* install(from);
    const before = (yield* told).length;
    // One holds what no one may write in, as a Go module cache does.
    const locked = `${parent}/toolbelt.Ab12Cd/go/mod`;
    yield* fs.makeDirectory(locked, { recursive: true });
    yield* fs.writeFileString(`${locked}/go.mod`, "");
    yield* fs.chmod(locked, 0o555);
    yield* fs.makeDirectory(`${parent}/toolbelt.Ef34Gh.replaced`);
    // Only what an install leaves is an install's to remove.
    yield* fs.makeDirectory(`${parent}/toolbelt.notes`);

    expect(yield* install(from)).toBe(false);

    expect(yield* beside).toEqual(["toolbelt.notes"]);
    expect((yield* told).slice(before).toSorted()).toEqual([
      `bayma: removed ${parent}/toolbelt.Ab12Cd, which an interrupted install left`,
      `bayma: removed ${parent}/toolbelt.Ef34Gh.replaced, which an interrupted install left`,
    ]);
  }),
);

installing(
  "an install waits for another bayma's, and only then removes what that one left",
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const { payload, install, version, parent, target, beside } = yield* given;
    const from = yield* payload("0.3.0");
    yield* fs.makeDirectory(`${parent}/toolbelt.Live01`, { recursive: true });
    const other = yield* Scope.make();
    yield* Scope.provide(lockFile(`${parent}/${TOOLBELT_INSTALL_LOCK}`), other);

    const waiting = yield* Effect.forkChild(install(from));
    yield* telling("bayma: waiting for another bayma");
    yield* TestClock.adjust("3 seconds");
    expect(yield* beside).toEqual(["toolbelt.Live01"]);
    yield* Scope.close(other, Exit.void);
    yield* TestClock.adjust("1 second");

    expect(yield* Fiber.join(waiting)).toBe(true);
    expect(yield* version).toBe("0.3.0\n");
    expect(yield* beside).toEqual([]);
    expect(yield* told).toEqual([
      `bayma: waiting for another bayma to finish installing the toolbelt at ${target}`,
      `bayma: removed ${parent}/toolbelt.Live01, which an interrupted install left`,
      `bayma: installing the 0.3.0 toolbelt at ${target}`,
      `bayma: installed the 0.3.0 toolbelt at ${target}`,
    ]);
  }),
);

installing(
  "an install stopped as it copies leaves nothing of itself, and the toolbelt there was",
  Effect.gen(function* () {
    const { payload, install, version, beside, parent } = yield* given;
    yield* install(yield* payload("0.2.0"));
    const from = yield* payload("0.3.0", 100);
    const copying = yield* Effect.forkChild(install(from));
    yield* telling("bayma: installing the 0.3.0");
    expect((yield* beside).length).toBe(1);

    yield* Fiber.interrupt(copying);

    expect(yield* beside).toEqual([]);
    expect(yield* version).toBe("0.2.0\n");

    // And one that waits for another bayma, whose own is left alone.
    const other = yield* Scope.make();
    yield* Scope.provide(lockFile(`${parent}/${TOOLBELT_INSTALL_LOCK}`), other);
    const waiting = yield* Effect.forkChild(install(from));
    yield* telling("bayma: waiting for another bayma to finish installing");
    yield* Fiber.interrupt(waiting);
    yield* Scope.close(other, Exit.void);
    expect(yield* version).toBe("0.2.0\n");
  }),
);
