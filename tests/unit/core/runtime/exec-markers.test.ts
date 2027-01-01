import { expect, live, promised, slow } from "@bayma/testing";
import { tmpdir } from "node:os";
import {
  buildMarkers,
  createPromptAwareEnvelopeCollector,
  parseExecWindow,
  ProcessTransport,
  boundRuntimeText,
  type ProcessSnapshotter,
  RUNTIME_OUTPUT_CAPTURE_POLICY,
} from "@bayma/engine";

live(
  "the marker parser reports finish only after the prompt follows done",
  promised(() => {
    const markers = buildMarkers();
    const incomplete = parseExecWindow(
      [
        `${markers.eventPrefix}{"kind":"stdout","text":"42\\n"}`,
        `${markers.eventPrefix}{"kind":"done"}`,
      ],
      markers,
      [">", "❯", "..."],
    );
    expect(incomplete.done).toBe(false);
    expect(incomplete.envelopes).toEqual([{ kind: "stdout", text: "42\n" }]);

    const complete = parseExecWindow(
      [
        `${markers.eventPrefix}{"kind":"stdout","text":"42\\n"}`,
        `${markers.eventPrefix}{"kind":"image","payloadPath":"/exec/image-1"}`,
        `${markers.eventPrefix}{"kind":"checkpoint-preserved"}`,
        `${markers.eventPrefix}{"kind":"checkpoint-unchanged"}`,
        `${markers.eventPrefix}{"kind":"done"}`,
        "> ",
      ],
      markers,
      [">", "❯", "..."],
    );
    expect(complete.done).toBe(true);
    expect(complete.envelopes).toEqual([
      { kind: "stdout", text: "42\n" },
      { kind: "image", payloadPath: "/exec/image-1" },
      { kind: "checkpoint-preserved" },
      { kind: "checkpoint-unchanged" },
    ]);

    const malformed = parseExecWindow(
      [
        `${markers.eventPrefix}{"kind":"invented","text":"poison"}`,
        `${markers.eventPrefix}{"kind":"stdout","text":{"not":"text"}}`,
        `${markers.eventPrefix}{"kind":"stdout"}`,
        `${markers.eventPrefix}{"kind":"done","text":"not done"}`,
        `${markers.eventPrefix}{"kind":"checkpoint"}`,
        `${markers.eventPrefix}{"kind":"checkpoint","checkpoint":{"runtimeId":"bun","codecId":"codec","codecVersion":1,"payloadKind":"json-inline"}}`,
        `${markers.eventPrefix}{"kind":"checkpoint","checkpoint":{"runtimeId":"bun","codecId":"codec","codecVersion":1,"payloadKind":"binary-sidecar","payloadPath":"payload.bin","inlineJson":null}}`,
        `${markers.eventPrefix}{"kind":"checkpoint","checkpoint":{"runtimeId":"bun","codecId":"codec","codecVersion":1,"payloadKind":"binary-sidecar","payloadPath":"payload.bin","sha256":"not-a-digest"}}`,
        `${markers.eventPrefix}{"kind":"checkpoint-preserved","text":"ambiguous"}`,
        `${markers.eventPrefix}{"kind":"checkpoint-unchanged","text":"ambiguous"}`,
        `${markers.eventPrefix}{"kind":"result","text":"42","extra":true}`,
        `${markers.eventPrefix}{"kind":"image"}`,
        `${markers.eventPrefix}{"kind":"image","payloadPath":""}`,
        `${markers.eventPrefix}{"kind":"image","payloadPath":{"not":"a path"}}`,
        `${markers.eventPrefix}{"kind":"image","payloadPath":"/exec/image-1","text":"ambiguous"}`,
        `${markers.eventPrefix}{"kind":"stdout","text":"42","payloadPath":"/exec/image-1"}`,
        `${markers.eventPrefix}{"kind":"done"}`,
        "> ",
      ],
      markers,
      [">"],
    );
    expect(malformed.done).toBe(true);
    expect(malformed.envelopes).toEqual([]);
  }),
);

live(
  "live collector processes noisy chunked output once",
  promised(() => {
    const markers = buildMarkers();
    const collector = createPromptAwareEnvelopeCollector(markers, [">"]);
    const noise = Array.from(
      { length: 10_000 },
      (_, index) => `unrelated terminal line ${index}\n`,
    ).join("");

    expect(collector.push(noise)).toEqual({ done: false, envelopes: [] });
    expect(
      collector.push(
        `${markers.eventPrefix}{"kind":"stdout","text":"once\\n"}\n` +
          `${markers.eventPrefix}{"kind":"do`,
      ),
    ).toEqual({
      done: false,
      envelopes: [{ kind: "stdout", text: "once\n" }],
    });
    expect(collector.push(`ne"}\n`)).toEqual({
      done: false,
      envelopes: [],
    });
    expect(collector.push("> ")).toEqual({ done: true, envelopes: [] });
    expect(collector.push("\n")).toEqual({ done: true, envelopes: [] });
  }),
);

live(
  "live collector discards unbounded raw line prefixes without losing later envelopes",
  promised(() => {
    const markers = buildMarkers();
    const collector = createPromptAwareEnvelopeCollector(markers, [">"]);
    for (let index = 0; index < 16; index += 1) {
      expect(collector.push("x".repeat(128 * 1024)).envelopes).toEqual([]);
    }
    const observed = collector.push(
      `${markers.eventPrefix}${JSON.stringify({ kind: "result", text: "42" })}\n` +
        `${markers.eventPrefix}${JSON.stringify({ kind: "done" })}\n> `,
    );
    expect(observed).toEqual({
      done: true,
      envelopes: [{ kind: "result", text: "42" }],
    });
  }),
);

live(
  "execution markers carry fresh cryptographic entropy",
  promised(() => {
    const first = buildMarkers().eventPrefix;
    const second = buildMarkers().eventPrefix;
    expect(first).toMatch(/^__BAYMA_EVENT_[0-9a-f]{32}__$/);
    expect(second).toMatch(/^__BAYMA_EVENT_[0-9a-f]{32}__$/);
    expect(second).not.toBe(first);
  }),
);

live(
  "runtime text bounds preserve UTF-8 and the exact byte ceiling",
  promised(() => {
    const bounded = boundRuntimeText("😀".repeat(40_000));
    expect(bounded.truncated).toBe(true);
    expect(bounded.text).toContain("Bayma truncated runtime message");
    expect(bounded.text).not.toContain("�");
    expect(Buffer.byteLength(bounded.text, "utf8")).toBeLessThanOrEqual(
      RUNTIME_OUTPUT_CAPTURE_POLICY.maxMessageBytes,
    );
  }),
);

slow(
  "process transport detects prompts split across output and ANSI chunks",
  "a process is started",
  promised(async () => {
    const transport = new ProcessTransport({
      platformId: "test",
      promptRe: /(?:^|[\r\n])❯ /g,
      startupTimeoutMs: 1_000,
      command: () => ({
        file: process.execPath,
        args: [
          "-e",
          `const output = Buffer.from("\\n\\x1b[32m❯ \\x1b[0m"); const split = output.indexOf(Buffer.from("❯")) + 1; process.stdout.write(output.subarray(0, split)); setTimeout(() => process.stdout.write(output.subarray(split)), 25); setInterval(() => undefined, 1_000);`,
        ],
      }),
    });
    const handle = await transport.startSession({
      sessionId: "sess_split_prompt",
      title: "split prompt",
      cwd: process.cwd(),
      cols: 80,
      rows: 24,
      scratchDir: tmpdir(),
    });
    try {
      await transport.waitForInitialPrompt(handle);
      expect(transport.promptCount(handle)).toBe(1);
    } finally {
      await transport.terminate(handle);
      await transport.shutdown();
    }
  }),
  { millis: 3_000 },
);

slow(
  "process transport never treats stderr as prompt authority",
  "a process is started",
  promised(async () => {
    const transport = new ProcessTransport({
      platformId: "test",
      promptRe: /(?:^|[\r\n])BAYMA> /g,
      startupTimeoutMs: 100,
      command: () => ({
        file: process.execPath,
        args: [
          "-e",
          `process.stderr.write("\\nBAYMA> "); setInterval(() => undefined, 1_000);`,
        ],
      }),
    });
    const handle = await transport.startSession({
      sessionId: "sess_stderr_prompt",
      title: "stderr prompt",
      cwd: process.cwd(),
      cols: 80,
      rows: 24,
      scratchDir: tmpdir(),
    });
    try {
      await expect(transport.waitForInitialPrompt(handle)).rejects.toThrow(
        "timed out waiting for prompt",
      );
      expect(transport.promptCount(handle)).toBe(0);
    } finally {
      await transport.terminate(handle);
      await transport.shutdown();
    }
  }),
  { millis: 3_000 },
);

slow(
  "process transport does not impose an undocumented global-regexp precondition",
  "a process is started",
  promised(async () => {
    const transport = new ProcessTransport({
      platformId: "test",
      promptRe: /(?:^|[\r\n])BAYMA> /,
      startupTimeoutMs: 1_000,
      command: () => ({
        file: process.execPath,
        args: [
          "-e",
          `process.stdout.write("\\nBAYMA> "); setInterval(() => undefined, 1_000);`,
        ],
      }),
    });
    const handle = await transport.startSession({
      sessionId: "sess_non_global_prompt",
      title: "non-global prompt matcher",
      cwd: process.cwd(),
      cols: 80,
      rows: 24,
      scratchDir: tmpdir(),
    });
    try {
      await transport.waitForInitialPrompt(handle);
      expect(transport.promptCount(handle)).toBe(1);
    } finally {
      await transport.terminate(handle);
      await transport.shutdown();
    }
  }),
  { millis: 3_000 },
);

/** A command that is on no PATH, as a runtime that is not installed. */
const MISSING_COMMAND = `bayma-command-that-does-not-exist-${process.pid}`;

/**
 * The snapshotter of a machine that has one, as bayma's image does: with it, a
 * transport records the stdio each runtime starts with through /bin/sh. It
 * snapshots nothing here.
 */
const SNAPSHOTTER: ProcessSnapshotter = {
  dump: () => {
    throw new Error("this transport only starts sessions");
  },
  restoreCommand: () => ({ file: "/bin/false", args: [] }),
  restoredPid: () => undefined,
  unrestorable: () => undefined,
  pidsPast: () => true,
  pidCounter: () => undefined,
  advancePidsPast: async () => undefined,
};

/** Whether a session of `transport` whose runtime is not installed fails, saying `said`. */
async function missingRuntimeFails(
  transport: ProcessTransport,
  said: string[],
): Promise<void> {
  const handle = await transport.startSession({
    sessionId: "sess_spawn_failure",
    title: "spawn failure",
    cwd: process.cwd(),
    cols: 80,
    rows: 24,
    scratchDir: tmpdir(),
  });
  try {
    const failure = await transport.waitForInitialPrompt(handle).then(
      () => new Error("the session started"),
      (error: unknown) => error as Error,
    );
    for (const text of said) expect(failure.message).toContain(text);
  } finally {
    await transport.shutdown();
  }
}

// Whether a transport has a snapshotter is the machine's, unless it is given
// one or none: each test gives its own, so that it holds wherever it runs.
live(
  "process transport reports a runtime it cannot run instead of crashing",
  promised(async () => {
    await missingRuntimeFails(
      new ProcessTransport({
        platformId: "test",
        promptRe: /(?:^|[\r\n])BAYMA> /g,
        startupTimeoutMs: 1_000,
        command: () => ({ file: MISSING_COMMAND, args: [] }),
        snapshots: false,
      }),
      // The shell that has the kernel kill it first cannot run it, and says so
      // as it exits.
      ["exited unexpectedly (code=127", `${MISSING_COMMAND}: not found`],
    );
  }),
);

live(
  "process transport that records its runtimes' stdio reports a runtime it cannot run",
  promised(async () => {
    await missingRuntimeFails(
      new ProcessTransport({
        platformId: "test",
        promptRe: /(?:^|[\r\n])BAYMA> /g,
        startupTimeoutMs: 1_000,
        command: () => ({ file: MISSING_COMMAND, args: [] }),
        snapshotter: SNAPSHOTTER,
      }),
      // The shell that records them cannot run it, and says so as it exits.
      ["exited unexpectedly (code=127", `${MISSING_COMMAND}: not found`],
    );
  }),
);
