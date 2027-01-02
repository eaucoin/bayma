/** The conversation itself: what a bayma is asked, in order, and what it answered. */
import { Effect, Ref, Schema } from "effect";

import { type Cells } from "./cells.ts";
import { type Exchange } from "./normal.ts";
import { type Server } from "@bayma/trial";

type Json = Schema.Json;

/** The longest an exec is waited for at once, and the most bayma takes. */
const LONGEST_MS = 300_000;

const Created = Schema.Struct({
  structuredContent: Schema.Struct({
    session: Schema.Struct({ session_id: Schema.String }),
  }),
});
const Ran = Schema.Struct({
  structuredContent: Schema.Struct({
    exec_id: Schema.String,
    stdout_text: Schema.String,
  }),
});

/** Asks `server`, keeping each step it is told to. */
const keeping = (server: Server, kept: Ref.Ref<ReadonlyArray<Exchange>>) => {
  const ask = Effect.fnUntraced(function* (
    step: string,
    method: string,
    params: Json,
  ) {
    const answered = yield* server.ask(method, params);
    yield* Ref.update(kept, (all) => [
      ...all,
      { step, asked: { method, params }, answered },
    ]);
    return answered;
  });
  return {
    ask,
    call: (step: string, name: string, args: Json) =>
      ask(step, "tools/call", { name, arguments: args }),
    /** Asked, and not kept. */
    quietly: (name: string, args: Json) =>
      server.ask("tools/call", { name, arguments: args }),
  };
};

const greet = Effect.fnUntraced(function* (server: Server) {
  const answered = yield* server.ask("initialize", {
    protocolVersion: "2025-11-25",
    capabilities: {},
    clientInfo: { name: "recording", version: "1" },
  });
  yield* server.tell("notifications/initialized");
  return answered;
});

/** What a server says of itself, and how it refuses what it cannot do. */
export const surface = Effect.fn("surface")(function* (server: Server) {
  const kept = yield* Ref.make<ReadonlyArray<Exchange>>([]);
  const { ask, call } = keeping(server, kept);
  const greeting = yield* greet(server);
  yield* ask("the tools", "tools/list", {});
  yield* ask("the resources", "resources/list", {});
  yield* ask("the templates of resources", "resources/templates/list", {});
  yield* ask("no sessions yet", "resources/read", { uri: "bayma:///sessions" });
  yield* ask("its level of logging", "logging/setLevel", { level: "error" });
  yield* ask("no method", "nothing/such", {});
  yield* ask("no resource", "resources/read", { uri: "bayma:///nothing" });
  yield* ask("no session's resource", "resources/read", {
    uri: "bayma:///session/nothing",
  });
  yield* call("no tool", "nothing", {});
  yield* call("no runtime", "session.create", {
    runtime: "cobol",
    title: "none",
    cwd: "/",
  });
  yield* call("no folder", "session.create", {
    runtime: "bun",
    title: "none",
    cwd: "/nothing/here",
  });
  for (const [name, args] of [
    ["session.acquire_controller", {}],
    ["session.release_controller", {}],
    ["exec", { code: "1" }],
    ["wait", { exec_id: "nothing" }],
    ["session.interrupt", {}],
    ["session.resize", { cols: 80, rows: 24 }],
    ["session.close", {}],
  ] satisfies ReadonlyArray<
    readonly [string, { readonly [key: string]: Json }]
  >) {
    yield* call(`${name}, of no session`, name, {
      session_id: "nothing",
      ...args,
    });
    yield* call(`${name}, told nothing`, name, {});
  }
  return [
    { step: "the greeting", asked: "initialize", answered: greeting },
    ...(yield* Ref.get(kept)),
    { step: "heard unasked", asked: null, answered: yield* server.heard },
  ] satisfies ReadonlyArray<Exchange>;
});

/** A session from its start to its server's end: every cell of its runtime, and what is kept of them. */
export const firstSitting = Effect.fn("firstSitting")(function* (
  server: Server,
  runtime: string,
  cells: Cells,
  cwd: string,
) {
  const kept = yield* Ref.make<ReadonlyArray<Exchange>>([]);
  const { ask, call, quietly } = keeping(server, kept);
  yield* greet(server);
  const created = yield* Schema.decodeUnknownEffect(Created)(
    yield* call("create", "session.create", {
      runtime,
      title: `a ${runtime} session`,
      cwd,
    }),
  );
  const { session_id } = created.structuredContent.session;
  yield* ask("subscribe", "resources/subscribe", {
    uri: `bayma:///session/${session_id}`,
  });
  const run = (step: string, code: string) =>
    call(step, "exec", { session_id, code, yield_time_ms: LONGEST_MS });
  yield* run("define", cells.define);
  yield* run("read", cells.read);
  const said = yield* Schema.decodeUnknownEffect(Ran)(
    yield* run("out", cells.out),
  );
  yield* run("err", cells.err);
  const exec = `bayma:///session/${session_id}/exec/${said.structuredContent.exec_id}`;
  yield* run("failing", cells.failing);
  yield* run("refused", cells.refused);
  yield* run("read, after a failure", cells.read);
  yield* run("write a checkpoint", cells.writeCheckpoint);
  yield* run("show an image", cells.showImage);
  yield* call("resize", "session.resize", { session_id, cols: 100, rows: 30 });

  const { structuredContent: endless } = yield* Schema.decodeUnknownEffect(Ran)(
    yield* quietly("exec", {
      session_id,
      code: cells.endless,
      yield_time_ms: 0,
    }),
  );
  const waitFor = { session_id, exec_id: endless.exec_id, from_seq: 1 };
  // Until it says it runs; a runtime that says so only at a cell's end is given the same time.
  yield* quietly("wait", { ...waitFor, yield_time_ms: 2000 }).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(Ran)),
    Effect.map(({ structuredContent }) =>
      structuredContent.stdout_text.includes("going"),
    ),
    Effect.repeat({ times: 4, until: (going) => going }),
  );
  yield* call("interrupt", "session.interrupt", { session_id });
  yield* call("what was interrupted", "wait", {
    ...waitFor,
    yield_time_ms: LONGEST_MS,
  });
  yield* run("read, after an interrupt", cells.read);
  yield* ask("an exec", "resources/read", { uri: exec });
  yield* ask("its messages", "resources/read", { uri: `${exec}/messages` });
  yield* ask("the session", "resources/read", {
    uri: `bayma:///session/${session_id}`,
  });
  return {
    session_id,
    exchanges: [
      ...(yield* Ref.get(kept)),
      { step: "heard unasked", asked: null, answered: yield* server.heard },
    ] satisfies ReadonlyArray<Exchange>,
  };
});

/** The same session, found by the server that came after, and closed. */
export const secondSitting = Effect.fn("secondSitting")(function* (
  server: Server,
  session_id: string,
  cells: Cells,
) {
  const kept = yield* Ref.make<ReadonlyArray<Exchange>>([]);
  const { ask, call } = keeping(server, kept);
  yield* greet(server);
  yield* ask("the sessions left", "resources/read", {
    uri: "bayma:///sessions",
  });
  yield* call("take control", "session.acquire_controller", { session_id });
  const run = (step: string, code: string) =>
    call(step, "exec", { session_id, code, yield_time_ms: LONGEST_MS });
  yield* run("read the checkpoint, restarted", cells.readCheckpoint);
  yield* run("read, restarted", cells.read);
  yield* call("give up control", "session.release_controller", { session_id });
  yield* run("run, without control", cells.read);
  yield* call("take control again", "session.acquire_controller", {
    session_id,
  });
  yield* call("close", "session.close", { session_id });
  yield* run("run, closed", cells.read);
  return yield* Ref.get(kept);
});
