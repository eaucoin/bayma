/** A server as it ships, and the machine it runs on. */
import { expect, slow } from "@bayma/testing";
import { home, type Home, ran, TRIED } from "@bayma/trial";
import { writePayload } from "@bayma/payload/testing";
import { Effect, FileSystem, Path, Schedule } from "effect";

import { lasting } from "./talk.ts";

/** What stands on a line of `/proc/<pid>/smaps` that begins a mapping, and its file's inode. */
const MAPPING = /^[0-9a-f]+-[0-9a-f]+ \S+ \S+ \S+ (?<inode>\d+)/u;
const REFERENCED = /^Referenced: +(?<kib>\d+) kB/u;

/** How many bytes of memory that is no file's a process has used, as its `smaps` says. */
const usedIn = (smaps: string): number => {
  let isFile = false;
  let kib = 0;
  for (const line of smaps.split("\n")) {
    const inode = MAPPING.exec(line)?.groups?.["inode"];
    if (inode !== undefined) {
      isFile = inode !== "0";
    } else if (!isFile) {
      kib += Number(REFERENCED.exec(line)?.groups?.["kib"] ?? 0);
    }
  }
  return kib * 1024;
};

/** A cell that never ends, of each runtime whose host watches for its server's end while it runs one. */
const ENDLESS = {
  rust: "loop { std::hint::spin_loop(); }",
  lean: "#eval IO.sleep 3600000",
  go: "for {\n}",
} as const;

slow(
  "a server that is killed leaves no runtime running whose host watches for that, whatever it runs",
  "runtimes are started",
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const place = yield* home;
    const bayma = yield* place.serve();
    yield* Effect.forEach(Object.entries(ENDLESS), ([runtime, code]) =>
      Effect.flatMap(bayma.create(runtime), (session) =>
        session.start(code, 2000),
      ),
    );
    const started = yield* bayma.started;
    expect(started.length).toBeGreaterThanOrEqual(3);
    yield* bayma.signal("SIGKILL");
    yield* bayma.ended;
    const left = Effect.filter(started, (pid) => fs.exists(`/proc/${pid}`));
    yield* Effect.repeat(left, {
      until: (pids) => pids.length === 0,
      schedule: Schedule.spaced("100 millis"),
      times: 100,
    });
    const names = yield* Effect.forEach(yield* left, (pid) =>
      fs.readFileString(`/proc/${pid}/cmdline`),
    );
    expect(names).toEqual([]);
  }),
  TRIED,
);

slow(
  "one server at a time has a state directory",
  "servers are started",
  Effect.gen(function* () {
    const place = yield* home;
    yield* place.serve();
    const refused = yield* Effect.flip(place.serve());
    expect(lasting(place, refused.said)).toContain(
      "Error: Bayma state directory is already in use: <home>/state\n",
    );
  }),
  TRIED,
);

// A host that saves the server's sandbox again and again writes each page the server changed since the
// save before. Bun collects its whole heap after 10 s of quiet unless BUN_IDLE_GC_SECONDS is 0, which its
// documents do not say: this holds it to what it is set for.
slow(
  "a server uses little of its memory as it idles past when Bun would collect its heap",
  "it idles for twelve seconds",
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const place = yield* home;
    const { pid } = yield* place.serve();
    yield* Effect.sleep("2 seconds");
    yield* fs.writeFileString(`/proc/${pid}/clear_refs`, "1");
    yield* Effect.sleep("12 seconds");
    const used = usedIn(yield* fs.readFileString(`/proc/${pid}/smaps`));
    expect(used).toBeLessThan(4 * 1024 ** 2);
  }),
  TRIED,
);

/** A payload whose toolbelt is nothing but a file, and a home whose toolbelt is its own. */
const withToolbelt = Effect.fnUntraced(function* (place: Home) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const payload = path.join(place.directory, "payload");
  yield* writePayload(payload);
  yield* fs.makeDirectory(path.join(payload, "toolbelt"));
  yield* fs.writeFileString(path.join(payload, "toolbelt", "tool"), "");
  return {
    installed: path.join(place.directory, "data/bayma/toolbelt/tool"),
    env: {
      BAYMA_PAYLOAD_DIR: payload,
      XDG_DATA_HOME: path.join(place.directory, "data"),
    },
  };
});

slow(
  "a server answers before its toolbelt is there, which it installs as the command does",
  "servers are started",
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const place = yield* home;
    const { env, installed } = yield* withToolbelt(place);
    yield* place.serve({ env });
    yield* Effect.filterOrFail(fs.exists(installed), (is) => is).pipe(
      Effect.retry({ schedule: Schedule.spaced("50 millis"), times: 600 }),
    );
    const again = yield* ran(place.command(["install-toolbelt"], env));
    expect(`${again.code}: ${lasting(place, again.err)}`)
      .toMatchInlineSnapshot(`
      "0: bayma: the toolbelt at <home>/data/bayma/toolbelt is current
      "
    `);

    yield* fs.remove(installed.slice(0, installed.lastIndexOf("/")), {
      recursive: true,
    });
    const anew = yield* ran(place.command(["install-toolbelt"], env));
    expect(`${anew.code}: ${lasting(place, anew.err)}`).toMatchInlineSnapshot(`
      "0: bayma: installing the 9.9.9 toolbelt at <home>/data/bayma/toolbelt
      bayma: installed the 9.9.9 toolbelt at <home>/data/bayma/toolbelt
      "
    `);
  }),
  TRIED,
);
