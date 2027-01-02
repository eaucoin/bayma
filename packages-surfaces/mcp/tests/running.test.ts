/** Code run through the tools, and what is read of it. */
import { expect, live } from "@bayma/testing";
import { Effect, FileSystem, Schema } from "effect";

import { served } from "./support.ts";

const decodeCreated = Schema.decodeUnknownSync(
  Schema.Struct({ session: Schema.Struct({ session_id: Schema.String }) }),
);
const decodeRan = Schema.decodeUnknownSync(
  Schema.Struct({ exec_id: Schema.String }),
);
const decodeJson = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Json));
// A one-pixel PNG.
const PNG =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

type Given = Readonly<Record<string, number | string>>;

/** A session, and what asks for something in it. */
const begun = Effect.gen(function* () {
  const { client, world } = yield* served;
  const call = (name: string, given: Given) =>
    Effect.promise(() => client.callTool({ name, arguments: given }));
  const created = yield* call("session.create", {
    runtime: "bun",
    title: "a session",
    cwd: "/",
  });
  const sessionId = decodeCreated(created.structuredContent).session.session_id;
  const asks = (name: string, given: Given = {}) =>
    call(name, { session_id: sessionId, ...given });
  return { client, world, created, sessionId, asks };
});

live(
  "each tool does as it says, and answers with the session",
  Effect.gen(function* () {
    const { created, sessionId, asks } = yield* begun;
    expect(created.structuredContent).toMatchObject({
      session: {
        session_id: sessionId,
        runtime: "bun",
        status: "live_idle",
        controller_actor_id: "actor_1",
        history_length: 0,
      },
    });
    for (const [name, given, said] of [
      ["session.release_controller", {}, { status: "live_idle" }],
      ["session.acquire_controller", {}, { controller_actor_id: "actor_1" }],
      ["session.resize", { cols: 7, rows: 7 }, { status: "live_idle" }],
      ["session.interrupt", {}, { status: "live_idle" }],
      ["session.close", {}, { status: "closed" }],
    ] as const) {
      const { structuredContent, content } = yield* asks(name, given);
      expect(structuredContent).toMatchObject({ session: said });
      expect(content).toEqual([
        {
          type: "text",
          text: JSON.stringify(structuredContent, undefined, 2),
        },
      ]);
    }
    expect(yield* asks("session.close")).toEqual({
      content: [{ type: "text", text: `unknown session ${sessionId}` }],
      isError: true,
    });
  }),
);

live(
  "an exec not over in time is waited for, and each answer says what came since the one before",
  Effect.gen(function* () {
    const { world, sessionId, asks } = yield* begun;
    const first = yield* asks("exec", { code: "work()", yield_time_ms: 0 });
    expect(first.structuredContent).toMatchObject({
      session_id: sessionId,
      runtime: "bun",
      done: false,
      from_seq: 1,
      next_seq: 1,
      changed: false,
      truncated: false,
      images: [],
    });
    expect(first.content).toEqual([{ type: "text", text: "" }]);
    const { exec_id } = decodeRan(first.structuredContent);
    const { language } = world;
    yield* language.written(sessionId);
    yield* language.says(
      sessionId,
      { kind: "stdout", text: "one\r\ntwo" },
      { kind: "stderr", text: "careful\n" },
    );
    const some = yield* asks("wait", { exec_id, yield_time_ms: 20 });
    expect(some.structuredContent).toMatchObject({
      status: "running",
      next_seq: 3,
      changed: true,
      stdout_text: "one\ntwo",
      stderr_text: "careful\n",
    });
    expect(some.content).toEqual([{ type: "text", text: "one\ntwo\ncareful" }]);
    yield* language.ends(
      sessionId,
      { kind: "result", text: "42" },
      { kind: "result", text: "43" },
      { kind: "error", text: "boom" },
    );
    const rest = yield* asks("wait", { exec_id, from_seq: 3 });
    expect(rest.structuredContent).toMatchObject({
      status: "error",
      done: true,
      from_seq: 3,
      next_seq: 6,
      stdout_text: "",
      result_text: "42\n43",
      error_text: "boom",
    });
    expect(rest.content).toEqual([{ type: "text", text: "42\n43\nboom" }]);
  }),
);

live(
  "an answer longer than is asked for keeps each channel's ends, no character cut, and says what is gone",
  Effect.gen(function* () {
    const { world, sessionId, asks } = yield* begun;
    const first = yield* asks("exec", { code: "print()", yield_time_ms: 0 });
    const { exec_id } = decodeRan(first.structuredContent);
    yield* world.language.written(sessionId);
    yield* world.language.ends(
      sessionId,
      { kind: "stdout", text: "😀αβγδεζηθικλμνξοπρστυφχψω😀" },
      { kind: "stderr", text: "warning-warning" },
      { kind: "result", text: "ok" },
    );
    const waiting = (max_output_tokens: number) =>
      asks("wait", { exec_id, max_output_tokens });
    expect((yield* waiting(20)).structuredContent).toMatchObject({
      truncated: false,
    });
    expect((yield* waiting(5)).structuredContent).toMatchObject({
      truncated: true,
      original_token_count: 19,
      stdout_text: "😀α…11 tokens truncated…ω😀",
      stderr_text: "wa…3 tokens truncated…ng",
      result_text: "ok",
    });
  }),
);

live(
  "an image follows the text of what showed it, and is read by its address",
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const { client, world, sessionId, asks } = yield* begun;
    const first = yield* asks("exec", { code: "show()", yield_time_ms: 0 });
    const { exec_id } = decodeRan(first.structuredContent);
    yield* world.language.written(sessionId);
    const payloadPath = `${world.directory}/plot.png`;
    yield* fs.writeFile(payloadPath, Uint8Array.fromBase64(PNG));
    yield* world.language.ends(
      sessionId,
      { kind: "stdout", text: "plotted\n" },
      { kind: "image", payloadPath },
    );
    const { content, structuredContent } = yield* asks("wait", { exec_id });
    const uri = `bayma:///session/${sessionId}/exec/${exec_id}/image/2`;
    expect(structuredContent).toMatchObject({
      images: [{ seq: 2, mime_type: "image/png", uri }],
    });
    expect(content).toEqual([
      { type: "text", text: "plotted" },
      { type: "image", data: PNG, mimeType: "image/png" },
    ]);
    const read = (at: string) =>
      Effect.promise(() => client.readResource({ uri: at }));
    expect(yield* read(uri)).toEqual({
      contents: [{ uri, mimeType: "image/png", blob: PNG }],
    });
  }),
);

live(
  "what the sessions are, ran and said is read as JSON, and only they are listed",
  Effect.gen(function* () {
    const { client, world, sessionId, asks } = yield* begun;
    const first = yield* asks("exec", { code: "1", yield_time_ms: 0 });
    const { exec_id } = decodeRan(first.structuredContent);
    yield* world.language.written(sessionId);
    yield* world.language.ends(sessionId, { kind: "result", text: "1" });
    yield* asks("wait", { exec_id });
    const { resources } = yield* Effect.promise(() => client.listResources());
    const session = `bayma:///session/${sessionId}`;
    expect(resources.map(({ uri, name }) => [uri, name])).toEqual([
      ["bayma:///sessions", "sessions"],
      ["bayma:///server/events", "server-events"],
      [session, "a session"],
    ]);
    const read = (uri: string) =>
      Effect.map(
        Effect.promise(() => client.readResource({ uri })),
        ({ contents }) =>
          decodeJson(
            contents.flatMap((each) => ("text" in each ? [each.text] : []))[0],
          ),
      );
    expect(yield* read("bayma:///sessions")).toMatchObject({
      sessions: [{ sessionId, title: "a session", status: "live_idle" }],
    });
    expect(yield* read("bayma:///server/events")).toHaveProperty(
      ["events", 0, "event"],
      { type: "session/started", sessionId, status: "live_idle" },
    );
    expect(yield* read(session)).toMatchObject({
      session: { sessionId, latestExecId: exec_id, execCount: 1 },
    });
    const exec = `${session}/exec/${exec_id}`;
    expect(yield* read(exec)).toMatchObject({
      sessionId,
      exec: { execId: exec_id, code: "1", status: "ok" },
    });
    expect(yield* read(`${exec}/messages`)).toMatchObject({
      sessionId,
      execId: exec_id,
      messages: [{ seq: 1, kind: "result", text: "1" }],
    });
  }),
);
