/** The Docker the environment names. */
import { layer, socketOf } from "@bayma/docker";
import { Effect } from "effect";

import { Invocation } from "./invocation.ts";

/** Gives `asking` the Docker DOCKER_HOST names, or the machine's own. */
export const connect = Effect.fnUntraced(function* <A, E, R>(
  asking: Effect.Effect<A, E, R>,
) {
  const { env } = yield* Invocation;
  const socket = yield* Effect.fromResult(socketOf(env["DOCKER_HOST"]));
  return yield* Effect.provide(asking, layer(socket));
});
