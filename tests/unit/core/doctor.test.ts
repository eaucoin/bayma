import { spyOn } from "bun:test";
import { expect, live, promised, slow } from "@bayma/testing";
import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  assertDoctorProcessResult,
  DOCTOR_RESULT_SCHEMA_VERSION,
  doctorSuccessOutput,
  runDoctor,
  snapshotterOf,
} from "@bayma/engine";
import { bun } from "@bayma/runtime-bun";
import { FakeRuntime } from "../../support/fake-runtime.ts";
import {
  keepLegacyCheckpoint,
  keepSession,
} from "../../support/state-files.ts";
import { withTempDir } from "../../support/temp.ts";

slow(
  "doctor cleans only the session it creates in a shared state directory",
  "a process is started",
  promised(async () => {
    await withTempDir(async (dir) => {
      const sessionId = "sess_preexisting";
      keepSession(dir, sessionId, {
        status: "suspended",
        checkpointRevision: "ckpt_kept",
        checkpointUpdatedAtMs: 2,
      });
      keepLegacyCheckpoint(dir, sessionId, "ckpt_kept", { answer: 41 });
      const kept = () =>
        Object.fromEntries(
          [...new Bun.Glob("{sessions,histories,checkpoints}/**").scanSync(dir)]
            .sort()
            .map((file) => [
              file,
              JSON.parse(readFileSync(join(dir, file), "utf8")) as unknown,
            ]),
        );
      const before = kept();

      await runDoctor([bun], { cwd: dir, stateDir: dir });

      expect(kept()).toEqual(before);
      expect(Object.keys(before)).toHaveLength(3);
    });
  }),
);

live(
  "doctor process evidence is exact and runtime bound",
  promised(() => {
    const success = {
      status: 0,
      stdout: doctorSuccessOutput(["python"], undefined) + "\n",
      stderr: "",
    };
    const message = "doctor process did not emit its exact success record";
    expect(() =>
      assertDoctorProcessResult(["python"], undefined, success),
    ).not.toThrow();
    expect(() =>
      assertDoctorProcessResult(["bun"], undefined, success),
    ).toThrow(message);
    expect(() =>
      assertDoctorProcessResult(["python", "bun"], undefined, success),
    ).toThrow(message);
    expect(() =>
      assertDoctorProcessResult(["python"], "no CRIU", success),
    ).toThrow(message);
    expect(() =>
      assertDoctorProcessResult(["python"], undefined, {
        ...success,
        stdout: success.stdout + "extra\n",
      }),
    ).toThrow(message);
    expect(() =>
      assertDoctorProcessResult(["python"], undefined, {
        ...success,
        stderr: "warning\n",
      }),
    ).toThrow(message);
    expect(() =>
      assertDoctorProcessResult(["python"], undefined, {
        ...success,
        status: 1,
      }),
    ).toThrow(message);
  }),
);

slow(
  "doctor reports whether sessions can be snapshotted here, and why not",
  "a process is started",
  promised(async () => {
    await withTempDir(async (dir) => {
      const criu = join(dir, "criu");
      writeFileSync(
        criu,
        "#!/bin/sh\necho 'Error (criu/crtools.c:1): simulated' >&2\nexit 1\n",
      );
      chmodSync(criu, 0o755);
      const printed: string[] = [];
      const log = spyOn(console, "log").mockImplementation((line: string) => {
        printed.push(line);
      });
      try {
        await runDoctor([bun], { cwd: dir, processSnapshotter: null });
        await runDoctor([bun], {
          cwd: dir,
          outputFormat: "json",
          processSnapshotter: snapshotterOf({
            criu,
            advancePids: "/opt/advance-pids",
          }),
        });
      } finally {
        log.mockRestore();
      }

      expect(printed[0]).toBe(
        "ok: Bayma passed for bun\nwarning: process snapshots do not work here, so sessions outlive the server through their checkpoints alone: criu and bayma-advance-pids are not both on PATH, as bayma's image puts them",
      );
      expect(JSON.parse(printed[1]!)).toEqual({
        schemaVersion: DOCTOR_RESULT_SCHEMA_VERSION,
        status: "passed",
        runtimes: ["bun"],
        processSnapshots: {
          available: false,
          reason: expect.stringMatching(
            /^process snapshot of \d+ failed:\nCRIU exited with status 1\nError \(criu\/crtools.c:1\): simulated$/,
          ),
        },
      });
    });
  }),
);

live(
  "doctor cleanup failures retain their nested diagnostics",
  promised(async () => {
    await withTempDir(async (dir) => {
      const fake = new FakeRuntime();
      fake.answer = "42";
      fake.checkpointValue = {};
      fake.terminationFailure = "simulated runtime cleanup failure";

      try {
        await runDoctor([bun], {
          cwd: dir,
          runtimes: new Map([["bun", fake.runtime]]),
        });
        throw new Error("doctor unexpectedly passed");
      } catch (error) {
        expect(error).toBeInstanceOf(AggregateError);
        expect(error).toHaveProperty(
          "message",
          expect.stringContaining("doctor cleanup failed"),
        );
        expect(error).toHaveProperty(
          "message",
          expect.stringContaining("simulated runtime cleanup failure"),
        );
      }
    });
  }),
);
