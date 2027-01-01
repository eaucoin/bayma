import { expect, promised, slow } from "@bayma/testing";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  describeExecNotice,
  digestBefore,
  DOCTOR_RESULT_SCHEMA_VERSION,
  doctorSuccessOutput,
  RUNTIME_IDS,
  type RuntimeId,
} from "@bayma/engine";
import {
  holdConnections,
  PROBE_CONNECTIONS,
  startEchoServer,
} from "../support/held-connections.ts";
import {
  McpStdioClient,
  waitForSettledExec,
  type ExecSnapshot,
} from "../support/mcp-stdio-client.ts";
import { expectExactMcpSurface } from "../support/mcp-surface.ts";
import { OtlpSink } from "../support/otlp-sink.ts";
import { RUNTIMES_LABEL } from "../../tooling/src/image.ts";

// bayma as its users run it: the image `bun run image` builds, started with
// `docker run` as the bayma command starts it, as the invoking user with a
// home mounted at its own path. Every server is a fresh container, so a REPL session that
// keeps its live state across two of them was restored from its process
// snapshot, not rebuilt from its checkpoint.

const repoRoot = resolve(import.meta.dir, "..", "..");
const version = JSON.parse(
  readFileSync(join(repoRoot, "packages", "server", "package.json"), "utf8"),
).version as string;
const IMAGE = `bayma:${version}`;
const IMAGE_TIMEOUT_MS = 1_800_000;

// What lets bayma snapshot REPL sessions within its own container.
const SNAPSHOT_FLAGS = [
  "--cap-add",
  "CHECKPOINT_RESTORE",
  "--cap-add",
  "SYS_PTRACE",
  "--security-opt",
  "seccomp=unconfined",
];

/** A home for one test, mounted at its own path, as the bayma command mounts $HOME. */
function makeHome(): { home: string; stateDir: string } {
  const home = mkdtempSync(join(tmpdir(), "bayma-image-"));
  const stateDir = join(home, ".local", "state", "bayma", "test");
  mkdirSync(stateDir, { recursive: true });
  return { home, stateDir };
}

function userFlags(home: string): string[] {
  return [
    "--user",
    `${process.getuid!()}:${process.getgid!()}`,
    "-e",
    `HOME=${home}`,
    "-v",
    `${home}:${home}`,
    "-w",
    home,
  ];
}

async function run(
  command: string[],
): Promise<{ exitCode: number; stdout: string; output: string }> {
  const child = Bun.spawn(command, { stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  return { exitCode: await child.exited, stdout, output: stdout + stderr };
}

/**
 * What the image's entrypoint runs, from `docker run`'s arguments on, with
 * the container's PID counter moved first so that its first process takes
 * `pid`, as if the container had started that many before; set at once as
 * root, `settingCounter`, the server then run as the invoking user, where
 * the counter is far ahead.
 */
async function entrypointFrom(
  pid: number,
  settingCounter = false,
): Promise<string[]> {
  const inspected = await run([
    "docker",
    "image",
    "inspect",
    "--format",
    "{{json .Config.Entrypoint}}",
    IMAGE,
  ]);
  expect(inspected.exitCode).toBe(0);
  const entrypoint = JSON.parse(inspected.stdout) as string[];
  const asUser = settingCounter
    ? [
        "setpriv",
        `--reuid=${process.getuid!()}`,
        `--regid=${process.getgid!()}`,
        "--clear-groups",
      ]
    : [];
  return [
    "--entrypoint",
    "sh",
    IMAGE,
    "-c",
    'bayma-advance-pids "$0" && exec "$@"',
    String(pid - 1),
    ...asUser,
    ...entrypoint,
  ];
}

// What lets the PID helper set the counter at once, as root in a container
// whose /proc/sys is writable, and which no AppArmor profile keeps from
// writing it, as Docker's own does, rather than climb to it.
const COUNTER_SETTING_FLAGS = [
  "--user",
  "0:0",
  "--security-opt",
  "systempaths=unconfined",
  "--security-opt",
  "apparmor=unconfined",
];

/**
 * Serve MCP from a fresh container, named `name`, its server's first process
 * at `firstPid` if given, `docker run` given `docker` besides. Closing the
 * client ends the server, which snapshots its idle REPL sessions on the way
 * out; `stop` waits for the container to be gone, as the next server would
 * have to.
 */
async function serve(
  home: string,
  stateDir: string,
  {
    firstPid,
    settingCounter = false,
    docker = [],
    image = IMAGE,
  }: {
    firstPid?: number;
    settingCounter?: boolean;
    docker?: string[];
    image?: string;
  } = {},
): Promise<{
  client: McpStdioClient;
  name: string;
  stop: () => Promise<void>;
}> {
  const name = `bayma-e2e-${process.pid}-${Date.now()}`;
  const client = await McpStdioClient.launch(
    {
      command: "docker",
      args: [
        "run",
        "-i",
        "--rm",
        "--name",
        name,
        ...userFlags(home),
        ...SNAPSHOT_FLAGS,
        ...(settingCounter ? COUNTER_SETTING_FLAGS : []),
        ...docker,
        ...(firstPid === undefined
          ? [image]
          : await entrypointFrom(firstPid, settingCounter)),
      ],
      binaryLabel: "bayma image",
    },
    { stateDir, defaultDurability: "checkpointed" },
  );
  return {
    client,
    name,
    async stop() {
      await client.close();
      // Gone already, or gone once it has finished shutting down.
      await run(["docker", "wait", name]);
    },
  };
}

async function execSettled(
  client: McpStdioClient,
  sessionId: string,
  code: string,
): Promise<ExecSnapshot> {
  const submitted = await client.callTool<ExecSnapshot>("exec", {
    session_id: sessionId,
    code,
    yield_time_ms: 1_000,
  });
  return waitForSettledExec(client, sessionId, submitted, {
    timeoutMs: 240_000,
  });
}

/** Code that leaves 41 in a live variable, and code that reads it plus one. */
const LIVE_STATE: Record<RuntimeId, { define: string; read: string }> = {
  bun: { define: "const marker = 41", read: "marker + 1" },
  python: { define: "marker = 41", read: "marker + 1" },
  "dotnet-script": { define: "var marker = 41;", read: "marker + 1" },
  rust: { define: "let marker = 41;", read: "marker + 1" },
  c: { define: "int marker = 41;", read: "marker + 1" },
  cpp: { define: "int marker = 41;", read: "marker + 1" },
  // Lean's sessions are never snapshotted; their checkpoints restore every
  // declaration, so the marker comes back all the same.
  lean: { define: "def marker := 41", read: "#eval marker + 1" },
  go: { define: "var marker = 41", read: "marker + 1" },
};

slow(
  "the image's doctor passes every runtime",
  "bayma is run as it is built",
  promised(async () => {
    const { home } = makeHome();
    try {
      const doctor = await run([
        "docker",
        "run",
        "--rm",
        ...userFlags(home),
        IMAGE,
        "doctor",
        "--format",
        "json",
      ]);
      expect(doctor.exitCode).toBe(0);
      // Without the options that let CRIU run, doctor names them.
      expect(JSON.parse(doctor.stdout)).toEqual({
        schemaVersion: DOCTOR_RESULT_SCHEMA_VERSION,
        status: "passed",
        runtimes: RUNTIME_IDS,
        processSnapshots: {
          available: false,
          reason: expect.stringMatching(
            /CRIU could not start \(.*EPERM\): .*; run bayma's container with --cap-add CHECKPOINT_RESTORE --cap-add SYS_PTRACE --security-opt seccomp=unconfined$/,
          ),
        },
      });
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  }),
  { millis: IMAGE_TIMEOUT_MS },
);

slow(
  "the image's doctor finds that REPL sessions can be snapshotted, run as the README says",
  "bayma is run as it is built",
  promised(async () => {
    const { home } = makeHome();
    try {
      const doctor = await run([
        "docker",
        "run",
        "--rm",
        ...userFlags(home),
        ...SNAPSHOT_FLAGS,
        IMAGE,
        "doctor",
        "--runtime",
        "bun",
        "--format",
        "json",
      ]);
      expect(doctor.exitCode).toBe(0);
      expect(doctor.stdout).toBe(
        doctorSuccessOutput(["bun"], undefined) + "\n",
      );
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  }),
  { millis: IMAGE_TIMEOUT_MS },
);

slow(
  "what the image's REPL sessions run writes no core file as it crashes, as on an Ubuntu host, unless it raises its limit, under tini as the container's first process",
  "bayma is run as it is built",
  promised(async () => {
    const { home, stateDir } = makeHome();
    try {
      // The hard limit the container is given, which the image leaves as is.
      const container = await run([
        "docker",
        "run",
        "--rm",
        "--entrypoint",
        "sh",
        IMAGE,
        "-c",
        "ulimit -H -c",
      ]);
      expect(container.exitCode).toBe(0);
      const server = await serve(home, stateDir);
      try {
        const created = await server.client.callTool<{
          session: { session_id: string };
        }>("session.create", { runtime: "python", title: "core", cwd: home });
        const sessionId = created.session.session_id;
        const limits = await execSettled(
          server.client,
          sessionId,
          [
            "import resource",
            "soft, hard = resource.getrlimit(resource.RLIMIT_CORE)",
            "resource.setrlimit(resource.RLIMIT_CORE, (hard, hard))",
            "raised = resource.getrlimit(resource.RLIMIT_CORE)[0] == hard",
            'first = open("/proc/1/cmdline").read().split("\\0")[0]',
            '(soft, "unlimited" if hard == resource.RLIM_INFINITY else str(hard), raised, first)',
          ].join("\n"),
        );
        expect({
          status: limits.status,
          result: limits.result_text?.trim(),
        }).toEqual({
          status: "ok",
          result: `(0, '${container.stdout.trim()}', True, 'tini')`,
        });
        await server.client.callTool("session.close", {
          session_id: sessionId,
        });
      } finally {
        await server.stop();
      }
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  }),
  { millis: IMAGE_TIMEOUT_MS },
);

slow(
  "the image's server runs without V8's memory reducer, and collects its garbage and its Bun sessions' as a save ends its sandbox, never as one leaves it running",
  "bayma is run as it is built",
  promised(async () => {
    const { home, stateDir } = makeHome();
    const sink = new OtlpSink();
    try {
      // Exporting its telemetry to the sink, on the host's network.
      const server = await serve(home, stateDir, {
        docker: [
          "--network",
          "host",
          "-e",
          `OTEL_EXPORTER_OTLP_ENDPOINT=${sink.url}`,
          "-e",
          "OTEL_EXPORTER_OTLP_PROTOCOL=http/json",
          "-e",
          "OTEL_BSP_SCHEDULE_DELAY=100",
        ],
      });
      try {
        const created = await server.client.callTool<{
          session: { session_id: string };
        }>("session.create", { runtime: "python", title: "flags", cwd: home });
        const sessionId = created.session.session_id;
        // A Bun session waiting at its prompt, which collects with the server.
        const bun = await server.client.callTool<{
          session: { session_id: string };
        }>("session.create", { runtime: "bun", title: "collect", cwd: home });
        const servers = await execSettled(
          server.client,
          sessionId,
          [
            "import json, os",
            "def argv(pid):",
            "    try:",
            '        return open(f"/proc/{pid}/cmdline").read().split("\\0")[:-1]',
            "    except OSError:",
            "        return []",
            'running = map(argv, filter(str.isdigit, os.listdir("/proc")))',
            'print(json.dumps([found for found in running if found[:1] == ["node"] and "mcp-stdio" in found]))',
          ].join("\n"),
        );
        expect(servers.status).toBe("ok");
        const [argv, ...others] = JSON.parse(
          servers.stdout_text!,
        ) as string[][];
        expect(others).toEqual([]);
        const program = argv!.slice(
          0,
          argv!.indexOf("/opt/bayma/bayma.js") + 1,
        );
        expect(program).toEqual([
          "node",
          "--no-memory-reducer",
          "--expose-gc",
          "--disable-warning=ExperimentalWarning",
          "/opt/bayma/bayma.js",
        ]);

        // The hook as a host runs it in the server's container: the server's
        // program, told the state directory, and of a save that leaves the
        // sandbox running.
        for (const args of [
          ["save", "--leave-running"],
          ["resume"],
          ["save"],
          ["resume"],
        ]) {
          const hook = await run([
            "docker",
            "exec",
            server.name,
            ...program,
            "sandbox-hook",
            ...args,
            "--state-dir",
            stateDir,
          ]);
          expect({ args, ...hook }).toMatchObject({ args, exitCode: 0 });
        }
        const deadline = Date.now() + 10_000;
        const named = (name: string) =>
          sink.spans.filter((span) => span.name === name);
        while (named("bayma.sandbox.save").length < 1 && Date.now() < deadline)
          await Bun.sleep(50);
        // The save that left the sandbox running is timed as a metric alone.
        const saves = named("bayma.sandbox.save");
        expect(
          saves.map(
            (save) => save.attributes["bayma.sandbox.save.leaves_running"],
          ),
        ).toEqual([false]);
        const [collected, ...again] = named("bayma.sandbox.collect");
        expect(again).toEqual([]);
        expect(collected!.parentSpanId).toBe(saves[0]!.spanId);
        expect(collected!.attributes["bayma.sandbox.collect.runtimes"]).toBe(1);
        const before = collected!.attributes["bayma.server.heap.before"];
        expect(before).toBeNumber();
        expect(
          collected!.attributes["bayma.server.heap.after"],
        ).toBeLessThanOrEqual(before as number);
        for (const closing of [sessionId, bun.session.session_id])
          await server.client.callTool("session.close", {
            session_id: closing,
          });
      } finally {
        await server.stop();
      }
    } finally {
      sink.stop();
      rmSync(home, { recursive: true, force: true });
    }
  }),
  { millis: IMAGE_TIMEOUT_MS },
);

slow(
  "REPL sessions in every runtime keep their live state across servers in fresh containers, again and again",
  "bayma is run as it is built",
  promised(async () => {
    const { home, stateDir } = makeHome();
    try {
      const sessions = new Map<RuntimeId, string>();
      // What the servers so far said, for a failure's message.
      let servers = "";
      const first = await serve(home, stateDir);
      try {
        expectExactMcpSurface({
          tools: await first.client.listTools(),
          resourceTemplates: await first.client.listResourceTemplates(),
          resources: await first.client.listResources(),
        });
        for (const runtimeId of RUNTIME_IDS) {
          const created = await first.client.callTool<{
            session: { session_id: string };
          }>("session.create", {
            runtime: runtimeId,
            title: `image-${runtimeId}`,
            cwd: home,
          });
          sessions.set(runtimeId, created.session.session_id);
          const defined = await execSettled(
            first.client,
            created.session.session_id,
            LIVE_STATE[runtimeId].define,
          );
          expect(defined.status).toBe("ok");
        }
      } finally {
        await first.stop();
        servers = first.client.serverOutput();
      }

      // The second server restores what the first dumped, and the third what
      // the second dumped of what it restored.
      for (const last of [false, true]) {
        const next = await serve(home, stateDir);
        try {
          for (const runtimeId of RUNTIME_IDS) {
            const sessionId = sessions.get(runtimeId)!;
            await next.client.callTool("session.acquire_controller", {
              session_id: sessionId,
            });
            const read = await execSettled(
              next.client,
              sessionId,
              LIVE_STATE[runtimeId].read,
            );
            expect({
              runtimeId,
              status: read.status,
              result: read.result_text?.trim(),
              error: read.error_text || undefined,
              servers:
                read.status === "ok"
                  ? undefined
                  : servers + next.client.serverOutput(),
            }).toEqual({
              runtimeId,
              status: "ok",
              result: "42",
              error: undefined,
              servers: undefined,
            });
            if (last)
              await next.client.callTool("session.close", {
                session_id: sessionId,
              });
          }
        } finally {
          await next.stop();
          servers += next.client.serverOutput();
        }
      }
      // Restored snapshots are deleted, and closed sessions leave nothing.
      expect(readdirSync(join(stateDir, "snapshots"))).toEqual([]);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  }),
  { millis: IMAGE_TIMEOUT_MS },
);

// The release before snapshots recorded which runtime they are of.
const RELEASED = "0.15.19";
const RELEASED_IMAGE =
  "ghcr.io/eaucoin/bayma@sha256:f44581271abe3c560e6480c3277b0034601333fd6c261e008270aefdcfdacaa1";

slow(
  "REPL sessions another version of bayma left come back whole where their runtime is the same, and from their checkpoints, saying so, where it is not",
  "bayma is run as it is built",
  promised(async () => {
    const { home, stateDir } = makeHome();
    try {
      const inspected = await run([
        "docker",
        "image",
        "inspect",
        "--format",
        `{{index .Config.Labels "${RUNTIMES_LABEL}"}}`,
        IMAGE,
      ]);
      expect(inspected.exitCode).toBe(0);
      const here = JSON.parse(inspected.stdout) as Record<RuntimeId, string>;
      // Lean's sessions are never snapshotted.
      const runtimes = RUNTIME_IDS.filter((id) => id !== "lean");
      const sessions = new Map<RuntimeId, string>();
      // Before its server is waited for, which answers within a minute.
      const pulled = await run(["docker", "pull", "--quiet", RELEASED_IMAGE]);
      expect({ ...pulled }).toMatchObject({ exitCode: 0 });
      const released = await serve(home, stateDir, { image: RELEASED_IMAGE });
      try {
        for (const runtimeId of runtimes) {
          const created = await released.client.callTool<{
            session: { session_id: string };
          }>("session.create", {
            runtime: runtimeId,
            title: `released-${runtimeId}`,
            cwd: home,
          });
          sessions.set(runtimeId, created.session.session_id);
          const defined = await execSettled(
            released.client,
            created.session.session_id,
            LIVE_STATE[runtimeId].define,
          );
          expect(defined.status).toBe("ok");
        }
      } finally {
        await released.stop();
      }

      const next = await serve(home, stateDir);
      try {
        const came: Record<string, unknown> = {};
        const expected: Record<string, unknown> = {};
        for (const runtimeId of runtimes) {
          const sessionId = sessions.get(runtimeId)!;
          await next.client.callTool("session.acquire_controller", {
            session_id: sessionId,
          });
          const read = await execSettled(
            next.client,
            sessionId,
            LIVE_STATE[runtimeId].read,
          );
          const same = digestBefore(RELEASED, runtimeId) === here[runtimeId];
          console.log(
            `${runtimeId}: ${same ? "the same runtime as" : "another runtime than"} ${RELEASED}'s`,
          );
          const whole =
            read.notice ===
            describeExecNotice({ returnedFrom: "process_snapshot" });
          came[runtimeId] = {
            whole,
            result: whole ? read.result_text?.trim() : undefined,
            told: whole || /cannot be restored here/.test(read.notice ?? ""),
          };
          expected[runtimeId] = {
            whole: same,
            result: same ? "42" : undefined,
            told: true,
          };
          await next.client.callTool("session.close", {
            session_id: sessionId,
          });
        }
        expect({ came, servers: next.client.serverOutput() }).toEqual({
          came: expected,
          servers: expect.any(String),
        });
      } finally {
        await next.stop();
      }
      expect(readdirSync(join(stateDir, "snapshots"))).toEqual([]);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  }),
  { millis: IMAGE_TIMEOUT_MS },
);

slow(
  "a REPL session restored from its process snapshot finds its connections closed, over loopback too, as it is told",
  "bayma is run as it is built",
  promised(async () => {
    const { home, stateDir } = makeHome();
    const peer = await startEchoServer();
    try {
      let sessionId: string;
      const first = await serve(home, stateDir);
      try {
        const created = await first.client.callTool<{
          session: { session_id: string };
        }>("session.create", {
          runtime: "python",
          title: "connections",
          cwd: home,
        });
        sessionId = created.session.session_id;
        const held = await execSettled(
          first.client,
          sessionId,
          holdConnections(peer),
        );
        expect({
          status: held.status,
          result: held.result_text?.trim(),
        }).toEqual({ status: "ok", result: "('open', 'open')" });
      } finally {
        await first.stop();
      }

      const second = await serve(home, stateDir);
      try {
        await second.client.callTool("session.acquire_controller", {
          session_id: sessionId,
        });
        const probed = await execSettled(
          second.client,
          sessionId,
          PROBE_CONNECTIONS,
        );
        expect({
          status: probed.status,
          result: probed.result_text?.trim(),
          notice: probed.notice,
        }).toEqual({
          status: "ok",
          result: "('closed', 'closed')",
          notice: describeExecNotice({ returnedFrom: "process_snapshot" }),
        });
        await second.client.callTool("session.close", {
          session_id: sessionId,
        });
      } finally {
        await second.stop();
      }
    } finally {
      peer.stop();
      rmSync(home, { recursive: true, force: true });
    }
  }),
  { millis: IMAGE_TIMEOUT_MS },
);

// As many processes as a container might start before its server.
const CONTAINER_START_PIDS = 1_000;

slow(
  "a REPL session comes back whole to a server whose own threads start where the session's tree would lie, had its server started it low",
  "bayma is run as it is built",
  promised(async () => {
    const { home, stateDir } = makeHome();
    try {
      let sessionId: string;
      const first = await serve(home, stateDir);
      try {
        const created = await first.client.callTool<{
          session: { session_id: string };
        }>("session.create", { runtime: "python", title: "pids", cwd: home });
        sessionId = created.session.session_id;
        // A thread of its own, so that the tree spans more than one ID.
        const defined = await execSettled(
          first.client,
          sessionId,
          "import threading\nthreading.Thread(target=threading.Event().wait, daemon=True).start()\nmarker = 41",
        );
        expect(defined.status).toBe("ok");
      } finally {
        await first.stop();
      }
      const { pid } = JSON.parse(
        readFileSync(join(stateDir, "sessions", `${sessionId}.json`), "utf8"),
      ).processSnapshot;

      // The next server starts at the tree's root, so far as a container's
      // first processes reach: its own threads, which start before it can
      // reserve any PID, take those a tree started that low needs.
      const second = await serve(home, stateDir, {
        firstPid: Math.min(pid, CONTAINER_START_PIDS),
      });
      try {
        await second.client.callTool("session.acquire_controller", {
          session_id: sessionId,
        });
        const read = await execSettled(second.client, sessionId, "marker + 1");
        expect({
          status: read.status,
          result: read.result_text?.trim(),
          error: read.error_text || undefined,
        }).toEqual({ status: "ok", result: "42", error: undefined });
        await second.client.callTool("session.close", {
          session_id: sessionId,
        });
      } finally {
        await second.stop();
      }
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  }),
  { millis: IMAGE_TIMEOUT_MS },
);

// A tree's highest PID after a container's PIDs have climbed for days, as the
// folder server's did, past which the server before this fix moved its PID
// counter a process a PID, some 250 s, before it served.
const FAR_PID = 3_000_000;
// How long a server may take to serve with such a snapshot stored, well
// within the 120 s a server is given to start where it is pooled.
const FAR_START_MS = 45_000;

slow(
  "a REPL session snapshotted with PIDs in the millions comes back whole to a server that starts at once, its PID counter left low",
  "bayma is run as it is built",
  promised(async () => {
    expect(
      Number(readFileSync("/proc/sys/kernel/pid_max", "utf8")),
    ).toBeGreaterThan(FAR_PID + 1_000);
    const { home, stateDir } = makeHome();
    try {
      let sessionId: string;
      // The counter set at once where the helper may write it: a process
      // started after takes the PID asked for, within seconds, not the
      // minutes a climb there takes.
      const set = await run([
        "timeout",
        "20",
        "docker",
        "run",
        "--rm",
        ...SNAPSHOT_FLAGS,
        ...COUNTER_SETTING_FLAGS,
        "--entrypoint",
        "sh",
        IMAGE,
        "-c",
        `bayma-advance-pids ${FAR_PID} && sh -c 'echo $$'`,
      ]);
      expect({ exitCode: set.exitCode, output: set.output.trim() }).toEqual({
        exitCode: 0,
        output: String(FAR_PID),
      });
      // Its PIDs where a long-running container's reach, the counter set to
      // them before its server starts, as climbing there would take minutes.
      const first = await serve(home, stateDir, {
        firstPid: FAR_PID,
        settingCounter: true,
      });
      try {
        const created = await first.client.callTool<{
          session: { session_id: string };
        }>("session.create", { runtime: "python", title: "far", cwd: home });
        sessionId = created.session.session_id;
        const defined = await execSettled(
          first.client,
          sessionId,
          "marker = 41",
        );
        expect(defined.status).toBe("ok");
      } finally {
        await first.stop();
      }
      const { maxPid } = JSON.parse(
        readFileSync(join(stateDir, "sessions", `${sessionId}.json`), "utf8"),
      ).processSnapshot;
      expect(maxPid).toBeGreaterThanOrEqual(FAR_PID);

      // A fresh container, its /proc/sys read-only and its counter low.
      const started = Date.now();
      const second = await serve(home, stateDir);
      try {
        await second.client.listTools();
        expect(Date.now() - started).toBeLessThan(FAR_START_MS);
        await second.client.callTool("session.acquire_controller", {
          session_id: sessionId,
        });
        const read = await execSettled(second.client, sessionId, "marker + 1");
        expect({
          status: read.status,
          result: read.result_text?.trim(),
          error: read.error_text || undefined,
        }).toEqual({ status: "ok", result: "42", error: undefined });
        expect(second.client.serverOutput()).toContain(
          "1 process snapshot(s) lie further ahead of the PID counter than a start moves it",
        );
        await second.client.callTool("session.close", {
          session_id: sessionId,
        });
      } finally {
        await second.stop();
      }
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  }),
  { millis: IMAGE_TIMEOUT_MS },
);

slow(
  "the image's PID helper refuses a PID its namespace cannot reach, leaving the counter where it was",
  "bayma is run as it is built",
  promised(async () => {
    const { home } = makeHome();
    try {
      const helper = await run([
        "docker",
        "run",
        "--rm",
        ...userFlags(home),
        "--entrypoint",
        "sh",
        IMAGE,
        "-c",
        [
          "before=$(sh -c 'echo $$')",
          "bayma-advance-pids $(cat /proc/sys/kernel/pid_max)",
          'echo "status $?"',
          "after=$(sh -c 'echo $$')",
          'echo "moved $((after - before))"',
        ].join("; "),
      ]);
      // By cat, the helper itself, and the shell that echoes `after`.
      expect(helper.stdout).toBe("status 1\nmoved 3\n");
      expect(helper.output).toMatch(
        /bayma-advance-pids: PID \d+ is not below this namespace's pid_max, \d+\n/,
      );
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  }),
  { millis: IMAGE_TIMEOUT_MS },
);

slow(
  "a REPL session snapshotted before a reboot comes back from its checkpoint",
  "bayma is run as it is built",
  promised(async () => {
    const { home, stateDir } = makeHome();
    try {
      let sessionId: string;
      const first = await serve(home, stateDir);
      try {
        const created = await first.client.callTool<{
          session: { session_id: string };
        }>("session.create", { runtime: "python", title: "reboot", cwd: home });
        sessionId = created.session.session_id;
        const defined = await execSettled(
          first.client,
          sessionId,
          'marker = 41\nbayma_write_checkpoint({"marker": 41})',
        );
        expect(defined.status).toBe("ok");
      } finally {
        await first.stop();
      }

      // As if the machine had restarted since the snapshot was taken.
      const catalogPath = join(stateDir, "sessions", `${sessionId}.json`);
      const catalog = JSON.parse(readFileSync(catalogPath, "utf8"));
      expect(catalog.status).toBe("suspended");
      catalog.processSnapshot.bootId = "00000000-0000-0000-0000-000000000000";
      writeFileSync(catalogPath, JSON.stringify(catalog, null, 2) + "\n");

      const second = await serve(home, stateDir);
      try {
        await second.client.callTool("session.acquire_controller", {
          session_id: sessionId,
        });
        const read = await execSettled(
          second.client,
          sessionId,
          '("marker" in globals(), bayma_read_checkpoint()["marker"] + 1)',
        );
        expect(read.status).toBe("ok");
        expect(read.result_text?.trim()).toBe("(False, 42)");
        await second.client.callTool("session.close", {
          session_id: sessionId,
        });
      } finally {
        await second.stop();
      }
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  }),
  { millis: IMAGE_TIMEOUT_MS },
);

slow(
  "a REPL session's runtime the kernel kills for its memory, started fresh or restored from its process snapshot, is said to have run out of its container's, and comes back",
  "bayma is run as it is built",
  promised(async () => {
    const { home, stateDir } = makeHome();
    // Its container limited, as a pod is, below what the runtime comes to
    // hold, with no swap to hold it in instead.
    const limited = ["--memory", "768m", "--memory-swap", "768m"];
    const hog =
      "held = bytearray(1024 << 20)\nfor at in range(0, len(held), 4096): held[at] = 1";
    // The exec ends in error saying why, and how what ran it ended: the
    // runtime, of the kernel's SIGKILL; CRIU, which ran a restored one, of
    // itself, as its tree did, or of the kernel's SIGKILL too: the kernel
    // kills it, not the server, where the server asks for memory while the
    // tree's is still being freed (packages/core/src/runtime/memory-kills.ts).
    const killed = (snapshot: ExecSnapshot, ...endings: string[]) => ({
      status: snapshot.status,
      killed: endings.some((ended) =>
        snapshot.error_text?.includes(
          `ran out of its memory (768Mi) and was killed by the kernel ${ended}`,
        ),
      ),
      snapshot,
    });
    // Its runtime started again, the next exec is told how.
    const cameBack = async (
      client: McpStdioClient,
      sessionId: string,
      started: string,
    ) => {
      const next = await execSettled(client, sessionId, "1 + 1");
      expect({
        status: next.status,
        result: next.result_text?.trim(),
        notice: next.notice,
      }).toMatchObject({
        status: "ok",
        result: "2",
        notice: expect.stringContaining(
          `ran out of its container's memory (768Mi) and was killed by the kernel, so it was started again ${started}`,
        ),
      });
    };
    const python = async (client: McpStdioClient, title: string) =>
      (
        await client.callTool<{ session: { session_id: string } }>(
          "session.create",
          { runtime: "python", title, cwd: home },
        )
      ).session.session_id;
    try {
      let restored: string;
      const first = await serve(home, stateDir, { docker: limited });
      try {
        // A runtime started fresh.
        const fresh = await python(first.client, "fresh");
        expect(
          killed(
            await execSettled(first.client, fresh, hog),
            "(code=null, signal=SIGKILL)",
          ),
        ).toMatchObject({ status: "error", killed: true });
        // Its only exec ended so, it committed no checkpoint.
        await cameBack(first.client, fresh, "afresh");
        await first.client.callTool("session.close", { session_id: fresh });
        // One that holds what the stop snapshots, for the next server to restore.
        restored = await python(first.client, "restored");
        const defined = await execSettled(
          first.client,
          restored,
          "marker = 41",
        );
        expect(defined.status).toBe("ok");
      } finally {
        await first.stop();
      }

      // Restored by CRIU, which runs it, from its process snapshot.
      const second = await serve(home, stateDir, { docker: limited });
      try {
        await second.client.callTool("session.acquire_controller", {
          session_id: restored,
        });
        const read = await execSettled(second.client, restored, "marker + 1");
        expect(read.result_text?.trim()).toBe("42");
        expect(
          killed(
            await execSettled(second.client, restored, hog),
            "(code=0, signal=none)",
            "(code=null, signal=SIGKILL)",
          ),
        ).toMatchObject({ status: "error", killed: true });
        await cameBack(
          second.client,
          restored,
          "from its checkpoint committed at",
        );
        await second.client.callTool("session.close", {
          session_id: restored,
        });
      } finally {
        await second.stop();
      }
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  }),
  { millis: IMAGE_TIMEOUT_MS },
);
