/** What Bun's REPL is given to run, and what one does as it is asked. */
import { Operator } from "@bayma/core/operator";
import {
  inFile,
  inPayload,
  machine,
  PREFIX,
  running,
  submitted,
} from "@bayma/languages/testing";
import { layer as cgroup } from "@bayma/process";
import { layer as hosts, type Runtime, RuntimeHost } from "@bayma/runtime-host";
import { layer as sandbox } from "@bayma/sandbox";
import { expect, live, slow } from "@bayma/testing";
import { Effect, Layer, Option, Predicate, Stream } from "effect";

import { bun, INSPECTION } from "../src/index.ts";

live(
  "the payload's Bun runs its own REPL",
  Effect.gen(function* () {
    const launched = yield* bun.profile.command({
      sessionId: "sess_1",
      cwd: "/",
      scratchDir: "/scratch",
    });
    expect(launched).toEqual({
      file: yield* inPayload("bun", "bun"),
      args: ["repl"],
      env: {},
    });
  }).pipe(Effect.provide(machine)),
);

live(
  "a cell is loaded into it in a program that is told of it, its checkpoint, and how much to show",
  Effect.gen(function* () {
    const code = "const text = `${1}`;\ntext";
    const { input, files } = yield* submitted(
      bun,
      running(code, inFile("bun", "binary-sidecar", "/kept/clone")),
    );
    expect(input).toBe(".load <exec>/x.ts\n");
    const [given = ""] = (files.get("x.ts") ?? "").split("\n");
    expect(given).toStartWith("const __baymaGiven = {");
    for (const told of [
      `"eventPrefix":"${PREFIX}"`,
      `"payloadPath":"/kept/clone"`,
      `"outputPath":"<exec>/checkpoint.bin"`,
      `"inspection":${JSON.stringify(INSPECTION)}`,
      `"code":${JSON.stringify(code)}`,
    ]) {
      expect(given).toContain(told);
    }
  }).pipe(Effect.provide(machine)),
);

/** What `runtime` prints once it is written `line`, as far as what `wanted` matches. */
const answer = Effect.fnUntraced(function* (
  runtime: Runtime,
  line: string,
  wanted: RegExp,
) {
  const events = yield* runtime.events;
  const decoder = new TextDecoder();
  yield* runtime.write(line);
  const said = yield* Stream.fromSubscription(events).pipe(
    Stream.map((event) =>
      Predicate.isTagged(event, "Output")
        ? decoder.decode(event.bytes, { stream: true })
        : "",
    ),
    Stream.scan(
      () => "",
      (before, more) => before + more,
    ),
    Stream.map((all) => wanted.exec(all)?.[1]),
    Stream.takeUntil((found) => found !== undefined),
    Stream.runLast,
  );
  return Option.getOrUndefined(said);
});

slow(
  "one at its prompt collects its garbage whole as it is asked to",
  "a Bun is started",
  Effect.gen(function* () {
    const host = yield* RuntimeHost;
    const runtime = yield* host.start(
      {
        ...bun.profile,
        command: () =>
          Effect.succeed({
            file: Bun.which("bun") ?? "no Bun on the PATH",
            args: ["repl"],
          }),
      },
      { sessionId: "sess_1", cwd: "/", scratchDir: "/tmp" },
    );
    yield* runtime.prompted();
    // Small objects that only weak references hold, which no collection that an allocation sets off
    // takes before a full one does.
    yield* answer(
      runtime,
      'globalThis.held = Array.from({ length: 20 }, (_, at) => new WeakRef({ at })); process.stdout.write("made" + "\\n"); void 0\n',
      /(made)\n/u,
    );
    yield* runtime.collectGarbage("5 seconds");
    const held = yield* answer(
      runtime,
      'process.stdout.write("held " + held.filter((ref) => ref.deref() !== undefined).length + "\\n"); void 0\n',
      /held (\d+)\n/u,
    );
    expect(Number(held)).toBeLessThan(10);
  }).pipe(
    Effect.provide(
      hosts.pipe(
        Layer.provide([
          cgroup("/nowhere"),
          sandbox,
          Layer.succeed(Operator, { tell: () => Effect.void }),
        ]),
      ),
    ),
  ),
);
