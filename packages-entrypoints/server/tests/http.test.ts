/** A server as it ships, over HTTP and with the host that saves and restores its sandbox. */
import { expect, slow } from "@bayma/testing";
import { home, type Home, ran, told, TRIED } from "@bayma/trial";
import { BunHttpServer } from "@effect/platform-bun";
import { Effect, FileSystem, Path, Ref } from "effect";
import { HttpServer, HttpServerRequest, HttpServerResponse } from "effect/http";

import { lasting } from "./talk.ts";

/** A trace its client is in, as it says in a request's headers. */
const TRACE = "4bf92f3577b34da6a3ce929d0e0e4736";

/** What an OpenTelemetry collector is sent: each export, and the token it came with. */
const collector = Effect.gen(function* () {
  const sent = yield* Ref.make<
    ReadonlyArray<{ readonly token: string | undefined; readonly text: string }>
  >([]);
  yield* HttpServer.serveEffect(
    Effect.gen(function* () {
      const { headers, text } = yield* HttpServerRequest.HttpServerRequest;
      const exported = { token: headers["authorization"], text: yield* text };
      yield* Ref.update(sent, (all) => [...all, exported]);
      return yield* HttpServerResponse.json({});
    }),
  );
  const { address } = yield* HttpServer.HttpServer;
  return {
    sent: Ref.get(sent),
    url: `http://127.0.0.1:${"port" in address ? address.port : 0}`,
  };
});

/** Runs the sandbox's hook as gVisor does, with `mode` in its environment: how it ended. */
const hook = (
  place: Home,
  mode: string,
  env: Readonly<Record<string, string>> = {},
) =>
  Effect.map(
    ran(
      place.command(["sandbox-hook", "--state-dir", place.state], {
        GVISOR_SAVE_RESTORE_AUTO_EXEC_MODE: mode,
        ...env,
      }),
    ),
    ({ code, err }) => `${mode} ${code}${err === "" ? "" : `, ${err}`}`,
  );

slow(
  "a server over HTTP has the clients its token lets in, tells each of its sessions of a restore, and stops once its host has let it",
  "a session is run",
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const { sent, url } = yield* collector;
    const place = yield* home;
    const tokenFile = path.join(place.directory, "token");
    yield* fs.writeFileString(tokenFile, "first\n");
    const server = yield* place.listen({
      args: [
        "--token-file",
        tokenFile,
        "--telemetry-token-file",
        tokenFile,
        "--stop-wait-ms",
        "60000",
      ],
      env: {
        OTEL_EXPORTER_OTLP_ENDPOINT: url,
        OTEL_EXPORTER_OTLP_PROTOCOL: "http/json",
        OTEL_BSP_SCHEDULE_DELAY: "100",
      },
    });
    const lines: Array<string> = [];
    const note = (step: string, what: string) =>
      Effect.sync(() => {
        lines.push(`${step}: ${lasting(place, what)}`);
      });
    /** Each client has the token the file holds as it asks. */
    const headers = Effect.map(
      Effect.orDie(fs.readFileString(tokenFile)),
      (token) => ({
        authorization: `Bearer ${token.trim()}`,
        traceparent: `00-${TRACE}-00f067aa0ba902b7-01`,
      }),
    );
    const statusWith = Effect.fnUntraced(function* (token: string) {
      const { status } = yield* server.request("GET", "/status", {
        headers: { authorization: `Bearer ${token}` },
      });
      yield* note(`/status with the ${token} token`, String(status));
    });

    const client = yield* server.client(headers);
    const other = yield* server.client(headers);
    yield* statusWith("first");
    yield* statusWith("second");
    const session = yield* client.create("bun");
    const taken = yield* Effect.flip(other.takeUp(session.id));
    yield* note("another client takes it up", taken.said);
    const flag = path.join(place.directory, "ends");
    const running = yield* session.start(
      `while (!(await Bun.file(${JSON.stringify(flag)}).exists())) await Bun.sleep(20); 42`,
    );

    yield* note("the sandbox is saved", yield* hook(place, "save"));
    yield* fs.writeFileString(tokenFile, "second\n");
    yield* note(
      "and restored elsewhere",
      yield* hook(place, "restore", {
        BAYMA_SANDBOX_STOP_REASON: "it ran out of its memory (4Gi)",
      }),
    );
    yield* statusWith("first");
    yield* statusWith("second");

    yield* server.signal("SIGTERM");
    yield* Effect.sleep("200 millis");
    yield* note("run as it is to stop", told(yield* session.run("1")));
    yield* fs.writeFileString(flag, "");
    yield* note("what ran all the while", told(yield* running.ends));
    yield* note("the stop is let go on", yield* hook(place, "stop"));
    yield* note("it ends with", String(yield* server.ended));
    yield* note("the hook of no server", yield* hook(place, "save"));
    expect(`\n${lines.join("\n")}\n`).toMatchInlineSnapshot(`
      "
      /status with the first token: 200
      /status with the second token: 401
      another client takes it up: controller lease already held
      the sandbox is saved: save 0
      and restored elsewhere: restore 0
      /status with the first token: 401
      /status with the second token: 200
      run as it is to stop: refused; because "the server is stopping: it holds its stop for up to 60 s for a save of its sandbox, and takes no new session or exec meanwhile"
      what ran all the while: ok; 42; told "bayma: this session came back whole with bayma's sandbox, restored from a snapshot taken at <when>, after the sandbox was stopped as it ran out of its memory (4Gi); its live state is as it was then, so what ran in it since is gone. Its connections over loopback, within the sandbox, are as they were too, but those beyond it were closed, unless the sandbox came back at the same address and its host kept them."
      the stop is let go on: stop 0
      it ends with: 0
      the hook of no server: save 1, no bayma server answers on <home>/state/sandbox-hook.sock: connect ENOENT <home>/state/sandbox-hook.sock

      "
    `);

    const exported = yield* sent;
    expect([...new Set(exported.map(({ token }) => token))]).toEqual([
      "Bearer first",
      "Bearer second",
    ]);
    const all = exported.map(({ text }) => text).join("\n");
    expect(
      [TRACE, "bayma.sandbox.restore"].filter((each) => !all.includes(each)),
    ).toEqual([]);
  }).pipe(Effect.provide(BunHttpServer.layer({ port: 0 }))),
  TRIED,
);

slow(
  "a server whose token file holds no token does not start",
  "a server is started",
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const place = yield* home;
    const tokenFile = path.join(place.directory, "token");
    yield* fs.writeFileString(tokenFile, " \n");
    const refused = yield* Effect.flip(
      place.listen({ args: ["--token-file", tokenFile] }),
    );
    expect(lasting(place, refused.said)).toMatchInlineSnapshot(`
      "Error: MCP HTTP bearer token must be non-empty, with no surrounding whitespace
      "
    `);
  }),
  TRIED,
);
