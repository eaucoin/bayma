// Registered in bunfig.toml: every test runs the runtimes from the payload
// `bun run payload` assembled, which is what bayma's image carries.
import { afterAll } from "bun:test";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Payload, PAYLOAD_MANIFEST } from "@bayma/payload";
import { installToolbelt } from "@bayma/toolbelt";
import { BunServices } from "@effect/platform-bun";
import { Effect } from "effect";
import { SHUTDOWN_TIMEOUT_MS } from "../../tooling/src/telemetry/exporting.ts";
import {
  startTelemetry,
  stopTelemetry,
} from "../../tooling/src/telemetry/index.ts";
import { payloadLayer, toolbeltPath } from "./payload.ts";

// What the test harness records, such as the output of the servers it starts,
// joins the trace of the command that ran the tests. Telemetry starts before
// the payload's environment, which leaves telemetry settings out, is applied,
// so the servers the tests start export nothing unless a test configures
// them to.
await startTelemetry();

const payloadDir = resolve(import.meta.dir, "..", "..", "dist", "payload");
if (existsSync(join(payloadDir, PAYLOAD_MANIFEST))) {
  // Servers the tests spawn run from the same payload, as the image names its
  // own.
  process.env.BAYMA_PAYLOAD_DIR = payloadDir;
  const { environment } = await Effect.runPromise(
    Effect.service(Payload).pipe(
      Effect.provide(payloadLayer),
      Effect.provide(BunServices.layer),
    ),
  );
  for (const name of Object.keys(process.env))
    if (!(name in environment)) delete process.env[name];
  Object.assign(process.env, environment);
}

// Servers the tests spawn install the payload's toolbelt under the data
// root; a fresh one keeps it out of the real home. It is installed once here,
// so no server a test starts spends the test's time copying it.
const dataHome = mkdtempSync(join(tmpdir(), "bayma-data-"));
process.env.XDG_DATA_HOME = dataHome;
if (process.env.BAYMA_PAYLOAD_DIR)
  await Effect.runPromise(
    installToolbelt(
      process.env.BAYMA_PAYLOAD_DIR,
      toolbeltPath(process.env),
    ).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

// A preload's afterAll runs once, after every test file. Exporting what is
// left gives up after SHUTDOWN_TIMEOUT_MS, which a backend that cannot be
// reached takes, so the hook may take that long, and a moment more.
afterAll(async () => {
  await stopTelemetry();
  // The installed toolbelt is tens of thousands of files, which take
  // seconds to remove, and on a busy disk longer than a hook may take; a
  // process of their own removes them, which outlives the test runner if
  // it must.
  spawn("rm", ["-rf", dataHome], { detached: true, stdio: "ignore" }).unref();
}, SHUTDOWN_TIMEOUT_MS + 1_000);
