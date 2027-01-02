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
import { bunAdapter } from "@bayma/runtime-bun";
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

      await runDoctor([bunAdapter], { cwd: dir, stateDir: dir });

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
        await runDoctor([bunAdapter], { cwd: dir, processSnapshotter: null });
        await runDoctor([bunAdapter], {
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

slow(
  "doctor cleanup failures retain their nested diagnostics",
  "a process is started",
  promised(async () => {
    await withTempDir(async (dir) => {
      const adapter = {
        ...bunAdapter,
        createTransport: () => {
          const transport = bunAdapter.createTransport();
          const failingTerminate = async (
            ...args: Parameters<typeof transport.terminate>
          ) => {
            await transport.terminate(...args);
            throw new AggregateError(
              [new Error("simulated locked child handle")],
              "simulated transport cleanup failure",
            );
          };
          return new Proxy(transport, {
            get(target, property, receiver) {
              if (property === "terminate") return failingTerminate;
              const value = Reflect.get(target, property, receiver);
              return typeof value === "function" ? value.bind(target) : value;
            },
          });
        },
      };

      try {
        await runDoctor([adapter], { cwd: dir });
        throw new Error("doctor unexpectedly passed");
      } catch (error) {
        expect(error).toBeInstanceOf(AggregateError);
        expect(error).toHaveProperty(
          "message",
          expect.stringContaining("doctor cleanup failed"),
        );
        expect(error).toHaveProperty(
          "message",
          expect.stringContaining("simulated transport cleanup failure"),
        );
        expect(error).toHaveProperty(
          "message",
          expect.stringContaining("simulated locked child handle"),
        );
      }
    });
  }),
);
