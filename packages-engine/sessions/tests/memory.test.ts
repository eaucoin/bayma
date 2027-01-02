/** What a runtime is said to hold, as the kernels bayma runs on say it. */
import { expect, live } from "@bayma/testing";
import { Effect, FileSystem, Option } from "effect";

import { HostMemory, hostMemoryLayer } from "../src/index.ts";

/** A process, by its PID, as /proc says it: of which group it is, and each file of its memory. */
type Processes = Readonly<
  Record<
    number,
    {
      readonly group?: number;
      readonly comm?: string;
      readonly smaps_rollup?: string;
      readonly status?: string;
      readonly smaps?: string;
    }
  >
>;

/** The kB that `pid` is said to hold, where /proc says `processes`. */
const kibOf = Effect.fnUntraced(function* (pid: number, processes: Processes) {
  const fs = yield* FileSystem.FileSystem;
  const proc = yield* fs.makeTempDirectoryScoped();
  for (const [each, { group, comm = "host", ...files }] of Object.entries(
    processes,
  )) {
    yield* fs.makeDirectory(`${proc}/${each}`);
    const stat =
      group === undefined
        ? {}
        : { stat: `${each} (${comm}) S 1 ${group} ${group} 0 -1 4194560\n` };
    for (const [name, text] of Object.entries({ ...files, ...stat })) {
      yield* fs.writeFileString(`${proc}/${each}/${name}`, text);
    }
  }
  const held = yield* Effect.provide(
    Effect.flatMap(HostMemory, ({ heldBy }) => heldBy(pid)),
    hostMemoryLayer(proc),
    { local: true },
  );
  return Option.getOrUndefined(Option.map(held, (bytes) => bytes / 1024));
});

/** What a file of /proc says, each of `kib` in a line. */
const saying = (kib: Readonly<Record<string, number>>) =>
  `${Object.entries(kib)
    .map(([name, each]) => `${name}:\t${each} kB`)
    .join("\n")}\n`;

live(
  "a runtime holds the anonymous memory and swap of every process of its group, and none of their files' pages",
  Effect.gen(function* () {
    const processes: Processes = {
      100: {
        group: 100,
        smaps_rollup: saying({ Rss: 51_000, Anonymous: 1000, Swap: 0 }),
      },
      101: {
        group: 100,
        comm: "evcxr child) S",
        smaps_rollup: saying({ Anonymous: 2000, Swap: 500 }),
      },
      200: {
        group: 200,
        smaps_rollup: saying({ Anonymous: 9000, Swap: 0 }),
      },
    };
    expect(yield* kibOf(100, processes)).toBe(3500);
    expect(yield* kibOf(101, processes)).toBe(3500);
    expect(yield* kibOf(999, processes)).toBeUndefined();
  }),
);

live(
  "a process without smaps_rollup is read from its status, one that has ended counts for nothing, and one untold leaves it all untold",
  Effect.gen(function* () {
    const processes: Processes = {
      100: { group: 100, status: saying({ RssAnon: 3000, VmSwap: 0 }) },
      102: {},
    };
    expect(yield* kibOf(100, processes)).toBe(3000);
    expect(
      yield* kibOf(100, { ...processes, 103: { group: 100 } }),
    ).toBeUndefined();
  }),
);

live(
  "under gVisor, which says it in smaps alone, every mapping's is summed",
  Effect.gen(function* () {
    const status = saying({ VmRSS: 70_000, VmData: 500_000 });
    const mappings = [60_000, 0, 2000].map(
      (kib, index) =>
        `0040${index}000-0040${index}fff rw-p 00000000 00:00 0 \n${saying({ Rss: kib + 10, Anonymous: kib, Swap: 0, SwapPss: 0 })}`,
    );
    expect(
      yield* kibOf(100, {
        100: { group: 100, status, smaps: mappings.join("") },
        101: {
          group: 100,
          status,
          smaps: saying({ Anonymous: 3000, Swap: 0 }),
        },
      }),
    ).toBe(65_000);
  }),
);

const forked = (own: number) => ({
  group: 100,
  smaps_rollup: saying({
    Anonymous: own + 8000,
    Pss_Anon: own + 4000,
    Swap: 200,
    SwapPss: 100,
  }),
});

live(
  "where each process's proportional share is said, the pages a fork left shared count once",
  Effect.gen(function* () {
    expect(yield* kibOf(100, { 100: forked(1000), 101: forked(2000) })).toBe(
      11_200,
    );
  }),
);
