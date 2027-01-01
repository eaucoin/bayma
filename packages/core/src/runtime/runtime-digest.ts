import { createHash } from "node:crypto";
import {
  lstatSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { failureMessage } from "@bayma/core/failure";
import { report } from "../telemetry/record.ts";
import type { RuntimeId } from "./id.ts";
import type { ProcessSnapshot } from "./process-snapshots.ts";

/**
 * Which runtime a process snapshot is of. The processes it holds map the
 * payload's files of their runtime and speak with the server as that bayma's
 * adapter for it does, so another version of bayma restores it where both are
 * as they were, which most releases leave most runtimes: a digest of them,
 * the payload's manifest carrying each runtime's and each snapshot its own.
 * What else a restore needs the same, the image's libraries, CRIU checks of
 * each file the processes map.
 */

/** The digest of the files `paths`, each a file or a tree of them: their contents, links, and what is executable, not when they were made. */
export function digestOfFiles(paths: readonly string[]): string {
  const digest = createHash("sha256");
  const visit = (path: string, name: string) => {
    const entry = lstatSync(path);
    if (entry.isDirectory()) {
      for (const child of readdirSync(path).sort())
        visit(join(path, child), `${name}/${child}`);
      return;
    }
    const [kind, content] = entry.isSymbolicLink()
      ? ["link", readlinkSync(path)]
      : [
          entry.mode & 0o100 ? "program" : "file",
          createHash("sha256").update(readFileSync(path)).digest("hex"),
        ];
    digest.update(`${JSON.stringify([name, kind, content])}\n`);
  };
  for (const [index, path] of paths.entries()) visit(path, String(index));
  return digest.digest("hex");
}

/**
 * The runtimes of bayma's versions whose payloads' manifests carry no digest
 * of them, and whose snapshots none, as this version's are digested.
 */
const DIGESTS_BEFORE: Readonly<
  Record<string, Readonly<Partial<Record<RuntimeId, string>>>>
> = {
  "0.15.19": {
    bun: "0ccf4ff197dc38cfa8e6d6babf08fccba290ff40cdde3de1389fec034f7977fb",
    python: "a40355446a24ef78fcd901d85affa674d7cd7dfdd9c6340f8b3eeb7e525b1c08",
    "dotnet-script":
      "c03685006478263ccab4c1a96cffc48294bc69e917771a71fbc6d39ddf628b21",
    rust: "a6723ce7aed65322db42ad0848c38d2a012788d19609eb54763c731aa178b037",
    c: "474041ea5b7e2c23687c06b58e2b8c396ee1a8f44b2906e6757c784c09f57dad",
    cpp: "474041ea5b7e2c23687c06b58e2b8c396ee1a8f44b2906e6757c784c09f57dad",
    lean: "b4e2b41a4074868363e2ae0be5b4d3c5c419e2d800ad93d25cb1461f305f5763",
    go: "fd4225cc8bd721ce82b1a2fed0a046e3480b07a6983f7f22757daf0999d458aa",
  },
};

/** The digest of `runtimeId` in bayma `version`, where that was released before payloads said it, and is known. */
export function digestBefore(
  version: string,
  runtimeId: RuntimeId,
): string | undefined {
  return DIGESTS_BEFORE[version]?.[runtimeId];
}

/** Where a snapshot's directory keeps the digest of its runtime. */
const DIGEST_FILE = "runtime.sha256";

/**
 * Record in `directory`, a snapshot just taken, that it is of the runtime of
 * `digest`, where the payload says one (payloadRuntimeDigest). One not recorded restores under this version of bayma alone.
 */
export function recordRuntimeDigest(
  directory: string,
  digest: string | undefined,
): void {
  if (!digest) return;
  try {
    writeFileSync(join(directory, DIGEST_FILE), digest);
  } catch (error) {
    report(
      `could not record which runtime the process snapshot in ${directory} is of: ${failureMessage(error)}`,
    );
  }
}

/**
 * Whether `snapshot`, in `directory`, is of the runtime `runtimeId` as this
 * bayma's payload has it, `here` its digest where the payload says one.
 */
export function ofThisRuntime(
  snapshot: ProcessSnapshot,
  directory: string,
  runtimeId: RuntimeId,
  here: string | undefined,
): boolean {
  if (!here) return false;
  let recorded: string | undefined;
  try {
    recorded = readFileSync(join(directory, DIGEST_FILE), "utf8").trim();
  } catch {
    recorded = digestBefore(snapshot.baymaVersion, runtimeId);
  }
  return recorded === here;
}
