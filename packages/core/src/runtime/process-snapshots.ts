import { existsSync } from "node:fs";
import { delimiter, join } from "node:path";
import {
  Criu,
  layer as criuLayer,
  NOT_ON_PATH,
  type Programs,
} from "@bayma/criu";
import { Context, Effect, Layer, Option, Scope } from "effect";
import { run, runNow } from "../effect.ts";

export { type ProcessSnapshot } from "@bayma/criu";

/** What takes process snapshots, and restores them: see @bayma/criu. */
export type ProcessSnapshotter = Criu["Service"];

function onPath(name: string, env: NodeJS.ProcessEnv): string | undefined {
  return (env.PATH ?? "")
    .split(delimiter)
    .filter(Boolean)
    .map((directory) => join(directory, name))
    .find((candidate) => existsSync(candidate));
}

/** The snapshotter that `programs` are. */
export function snapshotterOf(programs: Programs): ProcessSnapshotter {
  return runNow(
    Effect.map(
      // It lasts as long as the process.
      Scope.provide(Layer.build(criuLayer(programs)), Scope.makeUnsafe()),
      (context) => Context.get(context, Criu),
    ),
  );
}

function detectSnapshotter(env: NodeJS.ProcessEnv): ProcessSnapshotter | null {
  const criu = onPath("criu", env);
  const advancePids = onPath("bayma-advance-pids", env);
  return process.platform === "linux" && criu && advancePids
    ? snapshotterOf({ criu, advancePids })
    : null;
}

// This process's own environment is searched once.
let detected: ProcessSnapshotter | null | undefined;

/**
 * The snapshotter of this environment: CRIU and bayma's PID helper, where
 * bayma's image puts them on PATH, or null where there are none.
 */
export function processSnapshotter(
  env: NodeJS.ProcessEnv = process.env,
): ProcessSnapshotter | null {
  if (env !== process.env) return detectSnapshotter(env);
  if (detected === undefined) detected = detectSnapshotter(env);
  return detected;
}

/**
 * Why `snapshotter` cannot snapshot sessions here, or undefined if it can,
 * as dumping a process started for it finds, once.
 */
export async function snapshotsUnavailable(
  snapshotter: ProcessSnapshotter | null,
): Promise<string | undefined> {
  return snapshotter
    ? Option.getOrUndefined(await run(snapshotter.unavailable))
    : NOT_ON_PATH;
}
