/**
 * bayma's server, as a program. The sandbox hook, which gVisor starts as a process of its own on the
 * path of every save and restore of the sandbox the server runs in, loads none of the server: that is
 * loaded for every other command alone.
 */
import { runUnheeding } from "@bayma/core";
import { sandboxHook } from "@bayma/sandbox-hook/command";
import { Effect, Stdio } from "effect";

runUnheeding(
  Effect.gen(function* () {
    const { args } = yield* Stdio.Stdio;
    const [name, ...rest] = yield* args;
    if (name === "sandbox-hook") {
      return yield* sandboxHook(rest);
    }
    // eslint-disable-next-line no-restricted-syntax -- what the sandbox hook is to start without
    const { server } = yield* Effect.promise(() => import("./index.ts"));
    return yield* server(name === undefined ? [] : [name, ...rest]);
  }),
);
