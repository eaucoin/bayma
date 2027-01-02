// A development command for tests/unit/core/runtime/payload.test.ts to run in
// a process of its own, as applying a payload changes the process's
// environment and what its sessions' starts look at:
//
//   bun payload-runtime-command.ts PAYLOAD STATE_DIR STEP...
//
// applies PAYLOAD, then takes each STEP in turn, printing a JSON line for each:
//   env:NAME        what the environment holds of NAME
//   prepare:RUNTIME readies RUNTIME's files (preparePayloadRuntime)
//   create:bun      creates a Bun session of a session manager in STATE_DIR,
//                   whose transport only counts its starts
//   rm:PATH         removes PATH
//   touch:PATH      writes PATH, empty

import { rmSync, writeFileSync } from "node:fs";
import {
  applyPayloadEnvironment,
  preparePayloadRuntime,
  type RuntimeId,
  type StartSessionInput,
  type TransportSessionHandle,
} from "@bayma/engine";
import { engineOn } from "./fake-engine.ts";
import { FakeTransport } from "./fake-transport.ts";

class CountingTransport extends FakeTransport {
  startCount = 0;

  override async startSession(
    input: StartSessionInput,
  ): Promise<TransportSessionHandle> {
    this.startCount += 1;
    return super.startSession(input);
  }
}

if (import.meta.main) {
  const [payload, stateDir, ...steps] = process.argv.slice(2);
  if (!payload || !stateDir)
    throw new Error(
      "usage: bun payload-runtime-command.ts PAYLOAD STATE_DIR STEP...",
    );
  applyPayloadEnvironment(payload);
  const transport = new CountingTransport(false);
  const engine = await engineOn(stateDir, transport, {
    resolveCreatePolicy: () => ({ durabilityMode: "ephemeral" }),
  });
  for (const step of steps) {
    const at = step.indexOf(":");
    const [kind, value] = [step.slice(0, at), step.slice(at + 1)];
    try {
      if (kind === "env") console.log(JSON.stringify(process.env[value]));
      else if (kind === "prepare") {
        preparePayloadRuntime(value as RuntimeId);
        console.log(JSON.stringify("ok"));
      } else if (kind === "create") {
        await engine.manager.create("actor_1", "payload", stateDir);
        console.log(JSON.stringify({ starts: transport.startCount }));
      } else if (kind === "rm") {
        rmSync(value);
        console.log(JSON.stringify("ok"));
      } else if (kind === "touch") {
        writeFileSync(value, "");
        console.log(JSON.stringify("ok"));
      } else throw new Error(`unknown step ${step}`);
    } catch (error) {
      console.log(
        JSON.stringify({
          error: error instanceof Error ? error.message : String(error),
          starts: transport.startCount,
        }),
      );
    }
  }
  await engine.shutdown();
}
